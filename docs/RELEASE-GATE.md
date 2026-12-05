# Alpha release gate

Status: **pre-alpha; not approved for public deployment**. This page records current evidence and outstanding decisions. A checked automated test is evidence for its specific scenario, not a security review or proof that a release is safe.

The preliminary [security review notes](SECURITY-REVIEW.md) record the current trust boundaries and limitations; deployment-specific review and approval remain outstanding.

## Implementation and evidence

| Area | Current evidence | Still needed before release |
| --- | --- | --- |
| Authentication and accounts | Argon2id passwords, hashed sessions, account suspension and login throttling are covered by `tests/auth-api.test.mjs`; browser request checks are covered by `tests/browser-security.test.mjs`. | Review authentication, session lifecycle, CSRF and rate limits for the intended deployment, including proxy boundaries. |
| Providers and streaming | Provider credentials are encrypted. `tests/chat-api.test.mjs`, `tests/gateway-e2e.test.mjs` and `tests/outbound.test.mjs` cover quotas and HTTPS streaming using test fixtures. | Select a real provider and model, configure credentials securely, and pass the opt-in live provider smoke test. Test the selected provider's streaming and output-limit compatibility. |
| Browser chat and recall | `browser-tests/workflows.spec.js` exercises streaming, local history, export/import, account separation, recall and MCP interactions on desktop and mobile. | Review the UX and privacy model on the intended browsers. Browser-local history is not encrypted and is not included in server backups. |
| Remote MCP | Manual tool discovery and confirmed calls use account grants, request limits and schema validation. `tests/mcp-e2e.test.mjs` tests HTTPS and revocation with a fixture; `integration/mcp-sdk.mjs` tests the official SDK. A GitHub Actions smoke test discovered and called a read-only public documentation tool without credentials or user data. | Validate the specific MCP services intended for deployment; review authorization, tool approval, cancellation, SSRF and untrusted tool output. Tool calls are manual, not model-initiated. |
| Database and recovery | `tests/migrations.test.mjs` covers upgrade from the original version-1 schema and refusal of a newer version. `tests/backup.test.mjs` and the production-container smoke check cover backup and restore, including an encrypted MCP credential. | Perform an operator restore rehearsal with the intended persistent storage and separate key backup. Restoring a snapshot can restore old sessions and account state. |
| Deployment | CI checks the runtime image, loopback HTTPS staging and a single-host Compose template with a locally issued certificate. The latter publishes Caddy, not Watcher. | Define and review the actual Hostinger domain, public certificate issuance, proxy trust, firewall, secret storage, backup and operational monitoring before public exposure. The template is not deployment approval. |
| Packaging | CI creates a versioned source archive with a checksum and commit metadata after standard checks pass, and builds and starts a container from the extracted archive. | Review and publish a release only after the remaining gates pass. CI artifacts expire and are not release approval. |
| Memory roadmap | Local keyword recall is available through a user-selected chat draft. | Semantic memory, encrypted vault, advanced consolidation and native Memorilla integration remain future work. Do not claim native latent-token support. |

## Release decisions and checks

- [ ] Choose the inference provider and model; configure the endpoint and model as repository Actions variables and the key as an Actions secret. Do not place credentials in chat or the repository.
- [ ] Run the opt-in live provider smoke test and inspect its result. It sends a fixed synthetic prompt and can incur provider charges. On the Alpha branch, a push with `[live-provider-check]` in the head commit message starts the dedicated Actions job; ordinary pushes do not.
- [ ] Select and validate the MCP services intended for deployment; the public documentation smoke test does not establish compatibility with every service.
- [ ] Complete a security review of authentication, outbound networking, manual MCP execution, quotas, and untrusted tool content.
- [ ] Review the actual VPS deployment design and rehearse backup and restore with its storage and key-management procedures.
- [ ] Re-run all GitHub Actions checks on the exact proposed release commit and review the resulting browser screenshots.
- [ ] Review the final scope and confirm release readiness for the chosen deployment.

Passing CI alone does not establish readiness for a release or public deployment.
