# gteam-internal

`@apify/actor-utils/gteam-internal` is a separate export. Unlike the
top-level `safePushData`, it calls `Actor.pushData` / `Dataset.pushData`
directly instead of taking a `pushFn` — so `scripts/check-pushdata.mjs`
excludes this subfolder from its guard.

```ts
import { safePushData } from '@apify/actor-utils/gteam-internal';

// Plain push to the default dataset
await safePushData(item);

// Push + atomic charge for a pay-per-event Actor
const { chargeableWithinLimit } = await safePushData(item, { eventName: 'result-scraped' });

// Push to a named/aliased dataset (no atomic charge available for this case —
// charge separately with Actor.charge() if needed)
await safePushData(item, { alias: 'competitorAnalysis' });
```

Items that fail dataset schema-validation are repaired where possible and
dropped (with a logged error) otherwise, instead of failing the whole push —
see `pushDataWithSchemaRepair`. `apify`, `apify-client` and `@crawlee/core` are
optional peer dependencies, needed only if you use this subpath.

Pushes skip the Crawlee v4 storage transaction (`withDirectStorageAccess`), so
inside a request handler they are stored and charged right away, as in v3, and
not rolled back if the handler fails. Inside a transaction a push only reaches
the API at commit, too late to repair schema errors, and a charged push is
rejected.

Its test suite mocks `apify`/`apify-client` with Vitest's `vi.mock`, and runs
as part of the same `npm test` as everything else.
