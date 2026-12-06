# Phase 1 inference architecture

## Scope and boundaries

The existing gateway owns authenticated access, model enablement, usage accounting, audit, concurrency leases, request deadlines and response limits. `server/openai-provider.mjs` supplies cloud and local adapters for configuration validation, model discovery, streaming and a bounded synthetic check. `packages/core/contracts.ts` describes their interface. Provider errors are normalized without exposing upstream responses or credentials. Existing cloud records remain OpenAI-compatible providers and do not require recreation.

Cloud traffic uses the existing HTTPS hostname policy, public IPv4 filtering, DNS pinning, TLS verification and redirect rejection. Optional model discovery derives a same-origin `/models` route only for conventional `/chat/completions` endpoints; a provider can reject or omit it, and manual registration remains available. Malformed model-list responses receive a sanitized error and an instruction to check compatibility or register a model manually; transport failures remain a general error. Discovery and synthetic checks are administrator initiated. Discovery is cancelled when the administrator session or provider access changes; database-backed epochs also reject results after changes that are quickly reversed, including across instances. A synthetic check requires explicit confirmation, counts against the administrator's quota and can incur charges.

Local providers are explicitly enabled by the operator through one protected Unix socket. An administrator can register, enable, discover and check models through the existing management interface. The local adapter never receives cloud credentials or an arbitrary internal URL. The optional operator-run proxy permits only chat and model-list routes: loopback mode targets a fixed host loopback port; private HTTPS mode targets one pinned RFC 1918 IPv4 address with explicit CA and TLS hostname verification. The operator controls the socket and proxy configuration, including any separate private-engine credential. See [LOCAL-INFERENCE.md](LOCAL-INFERENCE.md) for setup, Docker namespace and permission requirements.

Model capability labels are administrator declarations. A separately confirmed synthetic streaming check records dated evidence for one configuration; it does not guarantee future behavior or verify vision, tools or embeddings. Model discovery does not itself register a model or verify its capabilities. Discovery results remain available while models are registered or removed, identify already registered IDs, and are cleared when the administration screen observes a provider configuration change. Chat loads browser-local conversations independently of the model list, and users can refresh the available list without signing out; an unavailable selection is cleared so they can explicitly choose another model.

## Migration and evidence

Schema versions 13–15 add local-provider and lease records, declared capability records, and synthetic-check evidence. Upgrades retain existing provider, model and credential records; older software refuses a newer schema. Tests cover upgrade, refusal of a newer version and rollback of an interrupted migration. Back up the database and encryption key before upgrading.

[GitHub Actions run #159](https://github.com/dlroqa/Watcher/actions/runs/47600020068) passed deterministic checks and the opt-in real-engine smoke tests for llama.cpp `server-b13004` and Ollama `0.40.21` using a small checksum-pinned test model. This evidence is limited to those versions, the test model and the CI environment. Later commits must be assessed by their own Actions runs.

## Remaining release validation

No real cloud provider, private deployment or production VPS has been validated by these checks. Cloud compatibility varies, real-engine results are not universal, and the proxy and gateway require deployment-specific security review. The [release gate](RELEASE-GATE.md) remains open; Phase 1 implementation and passing CI do not approve public deployment.
