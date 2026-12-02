# Engineering conventions

This document is the source of truth for repository engineering rules. [AGENTS.md](../AGENTS.md) points coding agents here. The optional `noodo-review` and `noodo-service-engineering` skills supply reusable workflows. [README.md](../README.md) documents the HTTP contract and setup.

## Responsibility boundaries

- `server.ts` constructs dependencies and maps public errors. `index.ts` owns process startup and shutdown.
- `http/chat.ts` owns validation, admission limits, SSE, and cancellation. `contracts.ts` owns shared request schemas and public error types.
- `ai/provider.ts` adapts the model SDK. Keep provider setup, response classification, and error redaction here.
- `ai/resource-contract.ts` owns the structured context and operation schemas. Derive the Claude tool schema from the validation schema. Treat the catalog as untrusted data and release validated operations only after model completion. The client owns deterministic execution and resource persistence.
- Keep chat requests self-contained. The caller supplies bounded history. Persist account data separately from chat generation.
- `http/account-data.ts` owns authentication and validation for account documents. The account data store shares the accounts SQLite connection, keys by authenticated user ID, and uses atomic revision checks to prevent stale writes. Accept sent chat state and saved resources on writes. Return legacy snapshots as stored so the app can recover drafts into browser storage. Keep raw data and account payloads out of logs.
- `http/auth.ts` owns authentication routes, origin checks, and session cookies. `auth/accounts.ts` owns SQLite persistence and credential verification. Validate the session before admitting a chat request. Bind logout to the username displayed in the client so another tab's current session is protected. Keep passwords, session tokens, and cookies out of logs.

## Correctness

Validate requests before accepting a stream. Keep public errors actionable without logging secrets, messages, or raw provider payloads. Explicitly signal complete answers and classify truncated or disconnected streams as incomplete. Propagate disconnect and shutdown to the model request. Clean up response listeners, heartbeats, and active request entries on every terminal path.

Keep provider retries disabled. Bound requests and active streams before invoking the model. Keep the model key server-side. When changing chat input, SSE events, or terminal behavior, verify the corresponding [app](../../noodo-app/README.md) client and tests.

## Validation

Use the repository's Node 22 wrapper for lint, typecheck, tests, and build. Run all four checks for code changes. Add focused tests around changed validation, streaming, cancellation, and terminal behavior. Distinguish mock-provider, live-provider, and deployment verification.
