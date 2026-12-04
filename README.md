# Watcher

A local-first, self-hosted multi-user AI WebUI with SQLite, centralized administration, model-independent inference, device-owned memory and modular MCP-ready connectors. Designed for Hostinger VPS deployment, with future semantic memory and native Memorilla integration.

## Status
Pre-alpha development; not production-ready.

For local development, install dependencies with `npm ci`, then run `node server/bootstrap-admin.mjs` in an interactive terminal to create the first administrator in an empty database. Set `WATCHER_DB_PATH` to choose a database path. Start the server with `npm start`. Administrators can list and create accounts and change roles or suspension through `/api/admin/users`; mutation requests must include `X-Watcher-Request: 1`. Suspending an account revokes its sessions, and the last active administrator cannot be suspended or demoted.

Provider configuration requires `WATCHER_SECRET_KEY`, a randomly generated 32-byte key encoded as 64 hexadecimal characters (generate with `openssl rand -hex 32`). Keep it outside the database and back it up securely: losing or changing it makes existing credentials unreadable. Administrators can add providers through `/api/admin/providers` and replace credentials at `/api/admin/providers/:id/credential`; secrets are encrypted at rest and never returned by these endpoints. Providers are created disabled: outbound request protections and inference are not implemented yet. Do not expose this pre-alpha service publicly.

## Alpha scope
React/TypeScript WebUI, Fastify gateway, SQLite WAL, invited accounts, secure sessions, administrator-managed inference providers and quotas, streaming chat, browser-local conversation history, versioned connector and memory contracts, Docker Compose and Caddy HTTPS.

## Expansion
Keyword recall and remote MCP first; local semantic embeddings and encrypted vault next; advanced memory consolidation and native Memorilla research later. Native latent tokens require compatible inference infrastructure and cannot be sent as ordinary text to arbitrary APIs.

## Privacy
No persistent server-side conversation archive. Active prompts and selected context are visible to the gateway and inference provider. Never commit credentials. Public deployment requires authentication, isolation, quotas, secret protection and migration tests.

## References
- https://github.com/janhq/jan
- https://github.com/snap-stanford/memorilla
- https://github.com/modelcontextprotocol/typescript-sdk
