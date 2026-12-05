# Watcher

A local-first, self-hosted multi-user AI WebUI with SQLite, centralized administration, model-independent inference, device-owned memory and modular MCP-ready connectors. Designed for Hostinger VPS deployment, with future semantic memory and native Memorilla integration.

## Status
Pre-alpha development; not production-ready.

For local development, install dependencies with `npm ci`, run `npm run build`, then run `node server/bootstrap-admin.mjs` in an interactive terminal to create the first administrator in an empty database. Set `WATCHER_DB_PATH` to choose a database path. Start the server with `npm start` and open `http://127.0.0.1:3000`. The chat interface stores conversations in the browser's IndexedDB, scoped by account ID; clearing browser data removes them. Administrators can list and create accounts and change roles or suspension through `/api/admin/users`; mutation requests must include `X-Watcher-Request: 1`. Suspending an account revokes its sessions, and the last active administrator cannot be suspended or demoted. Users can also end all existing sessions for their own account from the chat sidebar; sign-in attempts already being verified are invalidated and active chat streams are stopped when revocation is detected. A provider may already have received the request.

New database files are created with owner-only permissions on Unix-like systems. Existing database file permissions are not changed automatically; check and restrict the database, its directory, backups, and SQLite sidecar files when upgrading an existing installation.

Database schema updates run when Watcher opens the database. Back up the database and encryption key before upgrading. Watcher refuses to open a database marked with a newer schema version; use a compatible release rather than starting an older build against it.

Administrators can generate an invitation code in the administration screen. The code is displayed once, expires after 24 hours, and creates one standard user account when redeemed from the sign-in screen. Share it privately; possession of the code grants registration. Administrators can view and revoke pending invitations; codes cannot be recovered from the pending list.

Use **Export conversations** in the sidebar to download the signed-in account's local conversations as JSON. The export is readable, unencrypted text; store it appropriately. **Import conversations** adds a validated export as new copies to the currently signed-in account without overwriting existing conversations. The import file size limit is 10 MB.

The sidebar search matches keywords against titles and messages in the current account's conversations on this browser. Search runs locally and does not send the query or history to the server.

**Recall from conversations** searches the same local, account-scoped history and lets the user add a selected message excerpt to the current draft. Up to five matching messages per conversation are offered, with excerpts centered on a matching keyword. Excerpts are limited to 1,200 characters and indicate omitted text. The user reviews and sends the draft; recall does not automatically send history to a provider.

Use **Delete conversation** in an open chat to remove it from the current account's storage in this browser after confirming. This does not delete exported copies or copies in other browsers.

For long chats, Watcher sends the newest contiguous messages that fit its request limits (up to 50 messages and 100,000 JSON characters). It reports when earlier messages are omitted from a request; the complete conversation remains stored locally. An individual earlier message over 16,000 characters cannot be included in the context window.

While a response streams, Watcher periodically saves a local checkpoint. If a stream stops before the provider's completion marker, or the page reloads, the last saved partial response is labeled incomplete, including after export and import. Recent text may be lost if the page closes before its next checkpoint or the browser cannot save it. When a partial response fits into later conversation context, Watcher adds an interruption marker to the text sent to the provider; the locally saved response remains unchanged.

Provider configuration requires `WATCHER_SECRET_KEY`, a randomly generated 32-byte key encoded as 64 hexadecimal characters (generate with `openssl rand -hex 32`). Keep it outside the database and back it up securely: losing or changing it makes existing credentials unreadable. Administrators can add providers through `/api/admin/providers` and replace credentials at `/api/admin/providers/:id/credential`; secrets are encrypted at rest and never returned by these endpoints. Providers start disabled. An administrator can register a model at `/api/admin/providers/:id/models` and enable the provider with a PATCH to `/api/admin/providers/:id`. The endpoint must be the full HTTPS URL of an OpenAI-compatible chat completions API. Authenticated users can list models at `/api/models` and POST messages to `/api/chat/completions`, receiving a server-sent event stream. Requests require `X-Watcher-Request: 1`; the default limit is 100 attempts per user per UTC day, configurable by an administrator from 1 to 10000, including failed provider requests. Outbound connections currently support public IPv4 addresses only. This pre-alpha gateway has not been validated against a real provider and must not be exposed publicly.

Administrators can also set the requested maximum output tokens from 1 to 8192 (default 2048) and choose the provider's output-limit field: `max_tokens` (default), `max_completion_tokens`, or none. Enforcement depends on the provider, and providers may reject unsupported fields. Choosing none sends no token cap and may increase provider costs. Watcher separately caps the streamed response size; that cap does not guarantee a provider-side billing limit.

Provider names and endpoints can be edited in the administration panel. Changing an endpoint disables the provider; verify the destination before re-enabling because its existing API key will be sent there. Endpoint address checks are also performed when making outbound requests.

Provider requests have a 30-second socket inactivity timeout and a 120-second overall deadline covering DNS resolution and streaming. Canceling a chat aborts the request; the operating system's DNS lookup may still finish in the background, but Watcher will not open a connection after cancellation.

The live provider smoke test is opt-in and sends the fixed synthetic prompt “Reply with the word READY.” through Watcher, requesting at most 64 output tokens. Configure repository Actions variables `WATCHER_LIVE_ENDPOINT` (the full HTTPS chat-completions URL) and `WATCHER_LIVE_MODEL`, plus the secret `WATCHER_LIVE_API_KEY`; do not put keys in repository files or chat. Optionally set `WATCHER_LIVE_OUTPUT_LIMIT_PARAMETER` to `max_completion_tokens` for providers requiring that field; it defaults to `max_tokens` and cannot be disabled in the smoke test. A live run can incur provider charges. On the Alpha branch, a push whose head commit message contains `[live-provider-check]` explicitly runs the `live-provider-smoke` Actions job; ordinary pushes and pull requests do not run it. The separate **Manual live provider smoke test** workflow can be dispatched once GitHub makes that workflow available on the default branch. Neither path prints the credential or provider response.

An administrator can override the daily request limit per account in the Accounts panel. Leaving an account's limit blank restores the instance default. A lower limit takes effect immediately against requests already counted that UTC day.
The chat screen shows the signed-in account's requests used and effective daily limit; counts reset at midnight UTC and include failed provider attempts.

The administration screen can display recorded account, provider and configuration activity in pages. These local database records are operational audit aids, not a complete or tamper-proof security log; protect database access and backups accordingly.

To rotate the provider encryption key, first back up the database and old key, then stop every Watcher process using the database. Provide the old and new 64-character keys through `WATCHER_OLD_SECRET_KEY` and `WATCHER_NEW_SECRET_KEY` in a protected environment, and run `node server/rotate-key.mjs /path/to/watcher.sqlite`. After success, configure `WATCHER_SECRET_KEY` with the new key before restarting. The database updates provider and MCP credentials in one transaction; a wrong key, corrupt credential, or unsupported database schema rolls back the operation. Keep the old key with older backups, and protect both keys from shell history, logs and other users. The command does not itself stop running servers or change their configuration.

## Container development

With Docker Compose installed, set `WATCHER_SECRET_KEY` in your shell or an untracked `.env` file, then run `docker compose build` and `docker compose run --rm watcher node server/bootstrap-admin.mjs` in an interactive terminal. Start with `docker compose up -d`. The service listens only on the host's loopback interface; its database is in the `watcher_data` volume. The production cookie requires HTTPS, so use an HTTPS reverse proxy for browser sign-in. This configuration is a development foundation, not a public deployment: the release gates and Caddy configuration are still outstanding. Back up the database and its separate encryption key together; do not copy a live SQLite database without a consistent SQLite-aware backup or stopping the service first. Browser-local conversations are not included in the server volume.

For loopback HTTPS staging, run `docker compose -f compose.yaml -f compose.https.yaml up -d --build` and open `https://localhost:8443`. Caddy uses its own local certificate authority, which is not automatically trusted by the host browser; configure trust through your normal system administration process. This staging configuration binds only to loopback and is not a Hostinger or public-facing deployment. Watcher does not trust proxy headers, so all requests through Caddy currently share the proxy's login rate limit. Public use requires a reviewed domain, certificate, proxy trust and access-control configuration, as well as the remaining release gates.

For a separately secured proxy deployment, `WATCHER_TRUSTED_PROXY_IP` can be set to the exact socket address of one immediate trusted proxy. By default it is unset and forwarded addresses are ignored. Only set it when the proxy's address is stable, direct access to Watcher is restricted, and that proxy overwrites untrusted forwarding headers; anyone able to connect from the trusted address can otherwise spoof client addresses. The value must be a single concrete IP, not a subnet or wildcard. This option is not enabled in the supplied Compose files, and deployments with multiple proxy hops or CDNs require additional review.

To create a consistent snapshot while Watcher is running, run `node server/backup.mjs backup ./data/watcher.sqlite ./data/snapshot.sqlite`. To restore it, stop Watcher and run `node server/backup.mjs restore ./data/snapshot.sqlite ./data/restored.sqlite`, then point `WATCHER_DB_PATH` at the restored file. Both commands require a destination that does not already exist and verify SQLite integrity; they do not overwrite a database. In Compose, use `docker compose exec watcher node server/backup.mjs backup /app/data/watcher.sqlite /app/data/snapshot.sqlite` and copy that snapshot out of the volume for safekeeping. Store the separate `WATCHER_SECRET_KEY` securely: the snapshot cannot decrypt provider keys without it. Export conversations from each browser separately. Restored snapshots include existing session and account state; treat them as sensitive and validate a restoration before relying on it.

## Alpha scope
React/TypeScript WebUI, Fastify gateway, SQLite WAL, invited accounts, secure sessions, administrator-managed inference providers and quotas, streaming chat, browser-local conversation history, versioned connector and memory contracts, Docker Compose and Caddy HTTPS.

## Expansion
Keyword recall and remote MCP first; local semantic embeddings and encrypted vault next; advanced memory consolidation and native Memorilla research later. Native latent tokens require compatible inference infrastructure and cannot be sent as ordinary text to arbitrary APIs.

The generic connector registry does not yet have an MCP adapter. Remote MCP tools are available through the separate manual connection flow described below. The internal registry applies JSON input/output size limits, a concurrency ceiling and cooperative cancellation. It is not a sandbox: an adapter that ignores cancellation can continue running and retains its concurrency slot. A future runtime must derive grants from trusted server-side authorization and enforce isolation and resource budgets before enabling external connectors.

Administrators can prepare remote connection records in the administration screen or through `/api/admin/mcp-connections` (GET, POST with `name`, HTTPS `endpoint`, and optional `credential`, or DELETE by ID). Credentials use the same encryption key and atomic key-rotation procedure as provider credentials and are never returned by the API. Saving a record does not connect to a server. An administrator can explicitly check it to initialize a session and list tool names; this sends its configured credential to the server. Users with connection access can manually run discovered tools after reviewing the arguments and confirming each call. MCP calls are limited to 100 attempts per user per UTC day, including failures.

Administrators can also set per-account permissions on each connection. Granted users can see the connection name and explicitly discover its tool names; discovery contacts the configured server with its saved credential. Suspending an account removes its permissions, and deleting a connection removes its permissions. Execution checks these permissions again immediately before the remote call. Users can add an explicitly labeled result or excerpt to their chat draft and review it before sending; it is never sent automatically.

The manual tool screen shows the description and input schema supplied by the remote server. This information is untrusted, and Watcher validates arguments against supported JSON Schema 2020-12 and draft-07 schemas in a resource-limited worker. Unsupported dialects, keywords, formats and unresolved remote references are rejected. Supported formats are validated. If the description or schema changes after discovery, the call is rejected and the user must discover and review it again. A server may still change its behavior independently of its published description.

Administrators can replace or remove a saved MCP bearer token without deleting the connection or its account permissions. A credential change prevents an in-progress request from starting a tool call with the old credential after discovery; a call already sent to the remote server cannot be undone.

For servers that issue MCP session IDs, Watcher attempts to terminate each session after a check, discovery, or call. Cleanup is time-limited and best effort; a server may refuse or fail to receive it.

Users can stop an in-progress MCP request. Watcher also stops waiting when it detects that the session or connection access was revoked or the saved credential changed. A remote tool may already have completed or continued; check the remote outcome before retrying a stopped call.

MCP discovery is limited to ten attempts per account per minute, separately from administrator connection checks. These limits are shared through the database and include failed attempts.

GitHub Actions uploads the `browser-test-results` artifact with desktop and mobile screenshots of sign-in, chat, administration, provider settings and the connector catalog. These use isolated synthetic test data.

After the standard CI jobs pass, GitHub Actions creates a version-and-commit-named source archive, SHA-256 checksum and revision metadata as a workflow artifact. CI checks the checksum and builds and starts a container from the extracted archive. The artifact contains tracked source and deployment templates; it does not contain runtime credentials, database contents or a prebuilt image. It expires after 14 days and is a pre-alpha build artifact, not a release or deployment approval.

The optional `external-mcp-smoke` Actions job runs on a push whose commit message contains `[external-mcp-check]`. It discovers and invokes the public Cloudflare documentation search tool with a fixed synthetic query, without credentials or user data. External availability and compatibility may change, and this check does not establish compatibility with other MCP services.

The generic connector registry also includes an administrator-only grant API and an internal execution authorization check for future server connectors. Grants cannot be created for unavailable registry connectors; suspending an account removes its grants. This registry is separate from the manual MCP connection flow described above.

## Privacy
No persistent server-side conversation archive. Active prompts and selected context are visible to the gateway and inference provider. Never commit credentials. Public deployment requires authentication, isolation, quotas, secret protection and migration tests.

## References
- https://github.com/janhq/jan
- https://github.com/snap-stanford/memorilla
- https://github.com/modelcontextprotocol/typescript-sdk

MCP outbound work is limited to two simultaneous operations across Watcher instances sharing the same SQLite database. Slots use 30-second leases so a crashed process cannot hold one indefinitely; operations have a 20-second deadline plus up to two seconds for session cleanup. As with any expiring lease, a process paused beyond the lease can temporarily exceed the limit when it resumes.
