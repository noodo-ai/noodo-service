# Noodo service

An HTTP service with user accounts and streaming Claude chat. Each chat request includes its own conversation context and streams text and optional resource operations to the caller.

## Development

Use Node.js 22.13 or later in the 22.x line for SQLite support.

```bash
nvm use
npm ci
cp .env.example .env # Only for a new checkout
npm run dev
```

Set `ANTHROPIC_API_KEY` in the service's `.env`. A key from [Claude Console](https://platform.claude.com/settings/keys) requires API billing. The model is fixed to `claude-sonnet-4-6` in `src/config.ts`. `npm run models:list` can check model access.

The service listens on `127.0.0.1:3001` by default. Start [noodo-app](../noodo-app/README.md) separately. Set `ALLOWED_ORIGINS` to the exact origins that may submit authentication and chat requests. The service caps requests at six per minute per connecting IP, 30 per minute process-wide by default via `ANTHROPIC_REQUESTS_PER_MINUTE`, and ten active streams at once.

Accounts, sessions, and versioned account data are stored in `data/accounts.sqlite`. Set `ACCOUNTS_DB_PATH` to store the database elsewhere. The Docker image prepares `/app/data` for the `node` user. Use a persistent volume writable by that user and include the database in account backups.

## API

`GET /health` returns `{"status":"ok"}`.

- `POST /v1/auth/register` and `POST /v1/auth/login` accept `{ "username": "...", "password": "..." }` and return `{ "user": { "username": "..." } }` with a seven-day HttpOnly session cookie. Usernames are case-insensitive and use 3–32 ASCII letters, digits, underscores, or hyphens. Passwords are required and may contain up to 128 characters.
- `GET /v1/auth/session` returns the current user or `{ "user": null }`.
- `POST /v1/auth/logout` accepts the canonical username in `X-Noodo-Account`. It revokes the matching session and returns HTTP 204, including when the session is already gone. A different active account returns HTTP 409. Authentication POSTs and chat require an allowed Origin header. HTTPS deployments set the Secure cookie attribute.

### Account data

- `GET /v1/account/data` returns `{ "revision": 0, "data": null }` for a new account or its saved revision and document.
- `PUT /v1/account/data` accepts `{ "revision": 0, "data": { "version": 1, "chats": [], "saved": [] } }` and returns the new revision. Each chat contains `id`, `title`, `board`, and `turns`. A stale write returns HTTP 409. An exact replay of the last successful write returns its existing revision.
- Include the canonical session username in the `X-Noodo-Account` header for both methods. SQLite selects ownership from the authenticated session. Writes also require an allowed Origin. The 32 MiB limit covers sent chats, resource boards, and saved resource snapshots. New writes accept the current document shape. Reads still return older stored documents so the app can recover legacy drafts into browser storage.

### Chat

`POST /v1/chat` requires a valid session cookie and returns HTTP 401 when it is absent or expired. It accepts JSON with one to thirteen alternating `user` and `assistant` messages beginning and ending with `user`. Each message contains a non-blank `content` string of up to 24,000 UTF-16 code units. Total content is capped at 40,000 code units and the request body at 260,000 bytes.

```json
{
  "messages": [
    { "role": "user", "content": "Explain how tides work." }
  ]
}
```

On acceptance the service returns `text/event-stream`.

- `message.delta` delivers `{"text":"..."}`.
- `resource.operations` optionally delivers `{"operations":[...]}` before terminal completion for callers that opt in.
- `message.completed` delivers `{}` and marks a complete response.
- `message.failed` delivers `{"code":"...","message":"..."}` on model failure or truncation. Earlier text remains partial.

Failures before streaming return JSON `{"error":{"code":"...","message":"..."}}`. Disconnecting cancels generation. The service keeps chat content only while the request is active. Send fresh context to retry or follow up. Text-only requests allow up to 2,000 generated tokens. Requests with resource tools allow up to 4,000.

### Resource operations

Add `"resourceContext": {"version":1,"references":[],"items":[]}` to enable resource tools, including when creating the first empty table. Existing callers may omit this field and continue receiving only text and terminal events.

- Include up to 12 items with stable UUIDs, names, and kinds. Mark explicitly selected IDs in `references`. Table summaries may include field types, row and column counts, statistics for up to 16 columns, and three sample rows of up to 16 cells. The resource catalog is capped at 24,000 UTF-16 code units and sent to the model as an untrusted data document.
- The Claude client tool produces one ordered batch of up to eight operations. Supported operations are `create_table`, `derive_table`, `edit_table`, `update_table`, `create_chart`, `update_chart`, and `replay`. Existing resources use the exact IDs from the catalog. An operation can reference an earlier creation in the same batch by its `$key`. The [operation and context schemas](src/ai/resource-contract.ts) define the payloads.
- A response can consist of an operation event and an explicit completion without text. On failure, disconnect, or cancellation, callers must discard any uncommitted operations. Clients validate the batch against their data and apply it after completion. The service does not store files or execute calculations, SQL, or JavaScript from the model.

## Validation and deployment

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

Tests exercise the installed SDK with a mock transport. For production use `NODE_ENV=production`, inject server configuration, and serve the frontend and chat API under one HTTPS origin. Disable SSE proxy buffering and allow at least 75 seconds for proxy reads. The service emits heartbeats every 15 seconds. Registration is open to callers from allowed origins.
