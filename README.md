# Noodo service

A stateless HTTP service for basic multi-turn Claude chat. Each request includes its own conversation context and streams text back to the caller.

## Development

Use Node.js 22.

```bash
nvm use
npm ci
cp .env.example .env # Only for a new checkout
npm run dev
```

Set `ANTHROPIC_API_KEY` in the service's `.env`. A key from [Claude Console](https://platform.claude.com/settings/keys) requires API billing. The model is fixed to `claude-sonnet-4-6` in `src/config.ts`. `npm run models:list` can check model access.

The service listens on `127.0.0.1:3001` by default. Start [noodo-app](../noodo-app/README.md) separately. Set `ALLOWED_ORIGINS` to the exact origins that may submit chat requests. The service caps requests at six per minute per connecting IP, 30 per minute process-wide by default via `ANTHROPIC_REQUESTS_PER_MINUTE`, and ten active streams at once.

## API

`GET /health` returns `{"status":"ok"}`.

`POST /v1/chat` accepts JSON with one to thirteen alternating `user` and `assistant` messages beginning and ending with `user`. Each message contains a non-blank `content` string of up to 24,000 UTF-16 code units. Total content is capped at 40,000 code units and the request body at 260,000 bytes.

```json
{
  "messages": [
    { "role": "user", "content": "Explain how tides work." }
  ]
}
```

On acceptance the service returns `text/event-stream`.

- `message.delta` delivers `{"text":"..."}`.
- `message.completed` delivers `{}` and marks a complete response.
- `message.failed` delivers `{"code":"...","message":"..."}` on model failure or truncation. Earlier text remains partial.

Failures before streaming return JSON `{"error":{"code":"...","message":"..."}}`. Disconnecting cancels generation. The service keeps chat content only while the request is active. Send fresh context to retry or follow up. Each request allows up to 2,000 generated tokens.

## Validation and deployment

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

Tests exercise the installed SDK with a mock transport. For production use `NODE_ENV=production`, inject server configuration, and serve the frontend and chat API under one HTTPS origin. Disable SSE proxy buffering and allow at least 75 seconds for proxy reads. The service emits heartbeats every 15 seconds. Because the API accepts anonymous calls, expose it only to your intended network or enforce access and usage limits at the gateway.
