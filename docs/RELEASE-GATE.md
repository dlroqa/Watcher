# Alpha release gate

Status: **pre-alpha; not approved for public deployment**. This page records current evidence and outstanding decisions. A checked automated test is evidence for its specific scenario, not a security review or proof that a release is safe.

The preliminary [security review notes](SECURITY-REVIEW.md) record the current trust boundaries and limitations; deployment-specific review and approval remain outstanding.

## Development and validation status

| Track | Status |
| --- | --- |
| Application development | Active. Provider compatibility, model management, local inference, connectors, memory, administration and security can advance independently of deployment choices. |
| Automated validation | GitHub Actions runs deterministic unit, browser, container, interoperability and packaging checks. Check the exact commit's run for its result. |
| Live inference validation | Separate opt-in gate; a provider and model must be selected and configured securely before a live test. |
| External service validation | The read-only Cloudflare documentation MCP smoke test is an opt-in reference check, available through the `external_mcp` input when manually dispatching Watcher CI or the `[external-mcp-check]` push marker. Other services need their own validation before use. |
| Deployment validation | Loopback and synthetic single-host staging are exercised in CI. Actual VPS configuration and recovery remain to be reviewed. |
| Production release approval | Not approved. The release decisions below remain open; they do not block unrelated application development. |

## Implementation and evidence

| Area | Current evidence | Still needed before release |
| --- | --- | --- |
| Operations | The admin audit view supports category- and actor-filtered, cursor-paginated recorded activity. The admin screen shows a timestamped, transactionally consistent database snapshot with enabled model, provider and configured MCP connection counts, including enabled models with current synthetic streaming evidence and enabled models configured without a provider output-token limit and unexpired local, cloud-chat, cloud-administration and MCP leases, plus aggregate and paginated per-account counted inference and MCP tool-call attempts and current limits for the current UTC day. It excludes requests rejected before accounting and MCP discovery; CI and release approval are not inferred from runtime flags. | Define monitoring, alerts and incident handling for the actual deployment. Counts are configuration information, not live availability, access or connectivity checks. |
| Authentication and accounts | Argon2id passwords, hashed sessions, account suspension and login throttling are covered by `tests/auth-api.test.mjs`; browser request checks are covered by `tests/browser-security.test.mjs`. | Review authentication, session lifecycle, CSRF and rate limits for the intended deployment, including proxy boundaries. |
| Providers and streaming | Provider credentials are encrypted. Administrators can optionally restrict enabled models by account; existing models remain available to all active accounts by default. Deterministic tests cover quotas, HTTPS streaming and local socket isolation. An opt-in Actions run passed synthetic local checks with pinned llama.cpp and Ollama versions. | Select a real cloud provider and model for deployment, configure credentials securely, and pass the opt-in live provider smoke test. Test the selected provider's streaming and output-limit compatibility. |
| Browser chat and recall | `browser-tests/workflows.spec.js` exercises streaming, local history, export/import, account separation, recall and MCP interactions on desktop and mobile. | Review the UX and privacy model on the intended browsers. Browser-local history is not encrypted and is not included in server backups. |
| Remote MCP | Manual tool discovery and confirmed calls use account grants, optional connection-wide and per-account tool allowlists, request limits and schema validation. `tests/mcp-e2e.test.mjs` tests HTTPS and revocation with a fixture; `integration/mcp-sdk.mjs` tests the official SDK. [Actions run #802](https://github.com/dlroqa/Watcher/actions/runs/51805409038) discovered and called a read-only public documentation tool without credentials or user data on commit `e9e2658`. | Validate the specific MCP services intended for deployment; review authorization, tool approval, cancellation, SSRF and untrusted tool output. Tool calls are manual, not model-initiated. |
| Database and recovery | Migration and backup tests cover upgrades, encrypted credentials, access invalidation including stored MCP approvals, and SQLite integrity and foreign-key checks. CI also rehearses a restore into a separate file in a synthetic Compose volume. | Perform an operator restore rehearsal with the intended persistent storage and separate key backup. Restoring a snapshot can restore old account state. |
| Deployment | CI checks the runtime image, loopback HTTPS staging and a single-host Compose template with a locally issued certificate. The latter publishes Caddy, not Watcher. | Define and review the actual Hostinger domain, public certificate issuance, proxy trust, firewall, secret storage, backup and operational monitoring before public exposure. The template is not deployment approval. |
| Packaging | CI creates versioned source and container image artifacts with checksums after standard checks pass, and reloads and starts the image without rebuilding. | Review and publish a release only after the remaining gates pass. CI artifacts expire and are not release approval; the image platform must match the target host. |
| Memory | Browser-local keyword recall and an encrypted note vault are available; opt-in semantic search uses selected notes and an operator-enabled local embedding engine. Synthetic local-model checks cover limited cases. | Evaluate retrieval quality and no-answer behavior more broadly, review client-side encryption and backup recovery, and research advanced consolidation and Memorilla integration. Do not claim native latent-token support. |

## Release decisions and checks

- [ ] Choose the inference provider and model; configure the endpoint and model as repository Actions variables and the key as an Actions secret. Do not place credentials in chat or the repository.
- [ ] Run the opt-in live provider smoke test and inspect its result. It sends a fixed synthetic prompt and can incur provider charges. On the Alpha branch, a push with `[live-provider-check]` in the head commit message starts the dedicated Actions job; ordinary pushes do not.
- [ ] Select and validate the MCP services intended for deployment; the public documentation smoke test does not establish compatibility with every service.
- [ ] Complete a security review of authentication, outbound networking, manual MCP execution, quotas, and untrusted tool content.
- [ ] Review the actual VPS deployment design and rehearse backup and restore with its storage and key-management procedures.
- [ ] Re-run all GitHub Actions checks on the exact proposed release commit and review the resulting browser screenshots.
- [ ] Review the final scope and confirm release readiness for the chosen deployment.

Passing CI alone does not establish readiness for a release or public deployment.

The operational snapshot counts enabled models with synthetic-check evidence matching their current configuration. This is a point-in-time configuration and evidence count, not a live health check; it does not run a provider request or guarantee compatibility.

Audit actor filtering identifies the account that recorded an event, not every account affected by it. It combines with category and pagination; it is not a complete or tamper-proof audit trail.

Schema 36 adds an index for actor-filtered audit history. Large databases may take time and disk space to build it during upgrade. The migration is transactional, and older builds reject schema 36; back up the database and its separate encryption key before upgrading.

Schema 37 adds an independent, shared limit of eight cloud chat streams across gateway instances using the same SQLite database. An attempt rejected at capacity has already counted toward the account’s daily quota. Slots release on stream completion or failure and expire after 150 seconds following a crash; an expired lease cannot prevent a paused process from resuming, so it is not a comprehensive denial-of-service control. The limit does not share local inference or cloud-administration capacity. Older builds reject schema 37; back up the database and its separate encryption key before upgrading.

Database snapshots include lease records. A recent restore may therefore temporarily report occupied slots until their original expiry; review capacity after restore. Do not clear leases while any instance using that database may still have work in flight.
