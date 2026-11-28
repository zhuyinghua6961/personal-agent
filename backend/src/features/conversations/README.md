# Cloud conversations

The backend registers the authenticated `/v1/conversations` and `/v1/events` routes via the standard feature entry point. Apply the shared migrations and start the backend and worker in separate terminals from `backend/`. Both processes use `DATABASE_URL`, `LLM_RUNTIME_URL` and `RUNTIME_SERVICE_TOKEN` from the environment or `.env`. Backend OIDC settings are described in [Backend setup](../../../README.md).

```sh
npm ci
npm run db:migrate
npm run dev
```

```sh
node --env-file-if-exists=.env --import tsx src/features/conversations/worker-main.ts
```

After `npm run build`, run the worker with `node --env-file-if-exists=.env dist/features/conversations/worker-main.js`. Each worker processes one turn at a time. Run multiple workers against the same database for concurrent generation across conversations. If a worker process exits unexpectedly during a turn, an active worker marks that turn failed once its lease expires. The saved partial response remains visible and the conversation can accept a new turn.

Submission checks the model against the active Runtime catalog and persists that configuration version with the turn. The worker sends the stored version when it calls the private stream endpoint. In YAML mode the version is absent. Model history includes the most recent completed turns and is bounded by the Runtime message and request size limits.

Use the list snapshot's `lastEventId` as the starting cursor for `/v1/events`. When opening a detail snapshot, apply only buffered events for that conversation whose IDs exceed the detail cursor. Persist the last applied account event ID for reconnects. Each account retains its latest 10,000 events. A `410 CURSOR_EXPIRED` response indicates that the client needs a fresh snapshot. If a connected stream falls behind retention, it emits `error` with code `CURSOR_EXPIRED` and closes. `Last-Event-ID` takes precedence over `after`.

## Local demo and test

The integration test starts a local JWKS issuer, a mock private Runtime, an authenticated HTTP backend, and two worker processes. It creates and drops a PostgreSQL schema. Run from `backend/` with a PostgreSQL role that can create schemas.

```sh
TEST_DATABASE_URL=postgresql://127.0.0.1/personal_agent \
  node --import tsx --test test/conversations.test.ts
```
