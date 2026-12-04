# kavion-one-user-tracker

Browser SDK for **Kavion One User Tracker**. It records what a signed-in user
does (page views, clicks, downloads, shares, deletes, uploads, document
views, errors) and sends the events in small batches to the User Tracker
ingest endpoint (the AWS Lambda behind API Gateway, or the xtract-api
`POST /api/v1/user-tracker/ingest/` fallback).

- Zero runtime dependencies, ESM + CJS + TypeScript types, SSR-safe.
- **When it sends**:
  - create / update / delete (also upload, status change, restore, form
    submit, and clicks on Delete / Upload / Restore buttons): **at once**,
    together with whatever is queued;
  - everything else (page views, clicks, views, downloads): one batch
    **2 minutes after the first queued event** (`flushDelayMs`, or the
    session's `flush_delay_ms`); later events join that batch;
  - on page entry (what the start recorded, plus events left over from the
    last page) and on page exit;
  - nothing happened: nothing is sent.
- Identity is never taken from the browser: every request carries a short-lived
  HMAC token issued by the backend, and the ingest side stamps the user from it.
- Never reads form input values.

Full documentation: `xtract-api/docs/usertracker/02-sdk.md`.
Contract: `xtract-api/docs/usertracker/01-architecture-and-contracts.md`.

## Quick start

```ts
import { init, trackDocument, attachAxios, shutdown } from "kavion-one-user-tracker";

await init({
  getSession: async () => (await api.get("user-tracker/session/")).data.data,
  // Required: the access JWT, sent as Authorization: Bearer on every ingest call.
  getAuthToken: () => localStorage.getItem("dms_token"),
  apiIngestUrl: "https://api.example.com/api/v1/user-tracker/ingest/",
  basePath: "/xtract",
  resolveFeature: (path) => (path.includes("/documents") ? { feature: "documents" } : { feature: "other" }),
});

attachAxios(api); // adds X-KT-Session-Id / X-KT-Action-Id to API calls

trackDocument("download", { id: doc.id, name: doc.file_name });

await shutdown(); // on logout
```

## Source

Repository: <https://github.com/kavion-ai/kavion-one-user-tracker> (branch `main`). Contract and backend docs:
`xtract-api/docs/usertracker/` in the Kavion One backend.

## Scripts

```bash
git clone https://github.com/kavion-ai/kavion-one-user-tracker.git
cd kavion-one-user-tracker
npm install
npm run build     # dist/esm, dist/cjs, dist/types
npm test          # node:test suite (compiled with tsc)
npm pack          # kavion-one-user-tracker-<version>.tgz
```
