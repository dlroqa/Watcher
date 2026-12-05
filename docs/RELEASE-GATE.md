# Alpha release gate

This branch is pre-alpha. Health endpoint and database schema do not constitute a working chat application.

- [ ] Secure Argon2id authentication, opaque hashed sessions, CSRF and rate limits.
- [ ] Admin-only configuration and account management, encrypted provider keys, SSRF protection.
- [ ] Streaming inference, cancellation, bounded messages and atomic quotas.
- [ ] React chat/admin UI, account-scoped IndexedDB and export.
- [ ] Docker/Caddy, persistent volume, backup and restore.
- [ ] CI and integration tests, including cross-account isolation.
- [ ] Connector runtime authorization and budgets; review manual MCP execution and integration with chat before release.
- [ ] Native Memorilla deferred; no claim of latent memory support.

No public service deployment before release gates pass.
