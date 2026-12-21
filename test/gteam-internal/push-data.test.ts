import { activeStorageTransaction, withStorageTransaction } from '@crawlee/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { safePushData } from '../../src/gteam-internal/index.js';
import type { ValidationError } from '../../src/push-data-with-schema-repair/index.js';

vi.mock('apify', () => ({
    Actor: {
        pushData: vi.fn(),
        openDataset: vi.fn(),
        charge: vi.fn(),
    },
    log: {
        error: vi.fn(),
    },
}));

vi.mock('apify-client', () => {
    class ApifyApiError extends Error {
        data: unknown;

        constructor(message: string) {
            super(message);
            this.name = 'ApifyApiError';
        }
    }
    return { ApifyApiError };
});

// Import after mocks are defined so vi.mocked() works
const { Actor } = await import('apify');
const { ApifyApiError } = await import('apify-client');

// The real ApifyApiError takes (response, attempt); the mock above takes
// just a message. Cast the constructor to the mock's actual runtime shape
// instead of fighting the real package's .d.ts on every call site.
const MockApifyApiError = ApifyApiError as unknown as new (message: string) => Error & { data: unknown };
function makeApiError(message: string, data: unknown): Error & { data: unknown } {
    const error = new MockApifyApiError(message);
    error.data = data;
    return error;
}

// pushDataWithSchemaRepair only recognises an error as repairable when it
// carries this exact top-level shape (see isSchemaValidationError) — mirrors
// what the real Apify API actually reports on a schema-validation 400.
function createMockSchemaValidationError(
    invalidItems: { itemPosition: number; validationErrors: ValidationError[] }[],
) {
    const error = new MockApifyApiError('Validation failed') as Error & {
        type: string;
        statusCode: number;
        data: { invalidItems: typeof invalidItems };
    };
    error.type = 'schema-validation-error';
    error.statusCode = 400;
    error.data = { invalidItems };
    return error;
}

// A root-level error (empty instancePath) that cleanItemFields can never
// repair — there's no field to strip, so the item is dropped on round one
// with no extra pushFn call. Keeps these tests to a single push attempt.
const UNFIXABLE_ROOT_ERROR: ValidationError = {
    instancePath: '',
    keyword: 'type',
    params: { type: 'object' },
    message: 'must be object',
};

describe('safePushData', () => {
    let mockDataset: { pushData: ReturnType<typeof vi.fn> };

    beforeEach(() => {
        vi.clearAllMocks();
        mockDataset = { pushData: vi.fn().mockResolvedValue(undefined) };
        vi.mocked(Actor.pushData).mockResolvedValue(undefined as never);
        vi.mocked(Actor.openDataset).mockResolvedValue(mockDataset as never);
        vi.mocked(Actor.charge).mockResolvedValue({
            chargeableWithinLimit: {},
            eventChargeLimitReached: false,
            chargedCount: 1,
        } as never);
    });

    describe('default dataset (no alias)', () => {
        it('delegates to Actor.pushData(data) when no options given', async () => {
            const data = [{ id: 1 }, { id: 2 }];
            await safePushData(data);
            expect(Actor.pushData).toHaveBeenCalledWith(data);
            expect(Actor.openDataset).not.toHaveBeenCalled();
        });

        it('delegates to Actor.pushData(data, eventName) when eventName given', async () => {
            const data = [{ id: 1 }];
            await safePushData(data, { eventName: 'place-scraped' });
            expect(Actor.pushData).toHaveBeenCalledWith(data, 'place-scraped');
        });

        it('returns the ChargeResult from Actor.pushData', async () => {
            const chargeResult = { chargeableWithinLimit: {}, eventChargeLimitReached: false, chargedCount: 2 };
            vi.mocked(Actor.pushData).mockResolvedValue(chargeResult as never);
            const result = await safePushData([{ id: 1 }], { eventName: 'place-scraped' });
            expect(result).toBe(chargeResult);
        });
    });

    describe('named dataset (alias given)', () => {
        it('opens the aliased dataset and pushes to it', async () => {
            const data = [{ id: 1 }];
            await safePushData(data, { alias: 'myDataset' });
            expect(Actor.openDataset).toHaveBeenCalledWith({ alias: 'myDataset' });
            expect(mockDataset.pushData).toHaveBeenCalledWith(data);
            expect(Actor.pushData).not.toHaveBeenCalled();
        });

        it('never charges on an aliased push — the caller owns Actor.charge()', async () => {
            await safePushData([{ id: 1 }], { alias: 'ds' });
            expect(Actor.charge).not.toHaveBeenCalled();
        });

        it('returns void for an aliased push', async () => {
            const result = await safePushData([{ id: 1 }], { alias: 'ds' });
            expect(result).toBeUndefined();
        });
    });

    describe('inside a storage transaction (crawlee v4 request handler)', () => {
        it.each([
            ['default dataset', undefined],
            ['default dataset with eventName', { eventName: 'place-scraped' }],
            ['aliased dataset', { alias: 'ds' }],
        ] as const)('pushes outside the transaction: %s', async (_, options) => {
            const transactionsSeen: unknown[] = [];
            const recordTransaction = async () => {
                transactionsSeen.push(activeStorageTransaction());
            };
            vi.mocked(Actor.pushData).mockImplementation(recordTransaction as never);
            mockDataset.pushData.mockImplementation(recordTransaction);

            await withStorageTransaction(async () => {
                expect(activeStorageTransaction()).toBeDefined();
                await safePushData([{ id: 1 }], options as never);
            });

            expect(transactionsSeen).toEqual([undefined]);
        });
    });

    describe('error handling', () => {
        it('drops an unfixable item, logs it, and resolves instead of throwing (default dataset)', async () => {
            const apiError = createMockSchemaValidationError([
                { itemPosition: 0, validationErrors: [UNFIXABLE_ROOT_ERROR] },
            ]);
            vi.mocked(Actor.pushData).mockRejectedValueOnce(apiError as never);

            const result = await safePushData([{ id: 1 }]);

            expect(result).toBeUndefined();
            expect(Actor.pushData).toHaveBeenCalledTimes(1);
            expect(vi.mocked((await import('apify')).log.error)).toHaveBeenCalledWith(
                'Dataset validation failed',
                expect.objectContaining({ validationErrors: [UNFIXABLE_ROOT_ERROR] }),
            );
        });

        it('drops an unfixable item, logs it, and resolves instead of throwing (named dataset)', async () => {
            const apiError = createMockSchemaValidationError([
                { itemPosition: 0, validationErrors: [UNFIXABLE_ROOT_ERROR] },
            ]);
            mockDataset.pushData.mockRejectedValueOnce(apiError);

            const result = await safePushData([{ id: 1 }], { alias: 'ds' });

            expect(result).toBeUndefined();
            expect(mockDataset.pushData).toHaveBeenCalledTimes(1);
        });

        it('returns the NO_CHARGE_RESULT fallback when every item is dropped (eventName given)', async () => {
            const apiError = createMockSchemaValidationError([
                { itemPosition: 0, validationErrors: [UNFIXABLE_ROOT_ERROR] },
            ]);
            vi.mocked(Actor.pushData).mockRejectedValueOnce(apiError as never);

            const result = await safePushData([{ id: 1 }], { eventName: 'place-scraped' });

            expect(result).toEqual({ eventChargeLimitReached: false, chargedCount: 0, chargeableWithinLimit: {} });
        });

        it('rethrows ApifyApiError without invalidItems unchanged', async () => {
            const apiError = makeApiError('Not found', {});
            vi.mocked(Actor.pushData).mockRejectedValueOnce(apiError as never);

            await expect(safePushData([{ id: 1 }])).rejects.toBeInstanceOf(ApifyApiError);
        });

        it('rethrows ApifyApiError without invalidItems unchanged (named dataset)', async () => {
            const apiError = makeApiError('Not found', {});
            mockDataset.pushData.mockRejectedValueOnce(apiError);

            await expect(safePushData([{ id: 1 }], { alias: 'ds' })).rejects.toBeInstanceOf(ApifyApiError);
        });

        it('rethrows ApifyApiError where invalidItems is not an array unchanged', async () => {
            const apiError = makeApiError('Bad request', { invalidItems: 'not-an-array' });
            vi.mocked(Actor.pushData).mockRejectedValueOnce(apiError as never);

            await expect(safePushData([{ id: 1 }])).rejects.toBeInstanceOf(ApifyApiError);
        });

        it('rethrows generic errors unchanged', async () => {
            const err = new Error('Network error');
            vi.mocked(Actor.pushData).mockRejectedValueOnce(err as never);

            await expect(safePushData([{ id: 1 }])).rejects.toBe(err);
        });

        it('never charges on a dropped aliased push', async () => {
            const apiError = createMockSchemaValidationError([
                { itemPosition: 0, validationErrors: [UNFIXABLE_ROOT_ERROR] },
            ]);
            mockDataset.pushData.mockRejectedValueOnce(apiError);

            await safePushData([{ id: 1 }], { alias: 'ds' });
            expect(Actor.charge).not.toHaveBeenCalled();
        });
    });
});
