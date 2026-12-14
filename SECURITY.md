# Security Policy — GOD-X (`v0.1.0`)

## 1. Security Posture & Scope

GOD-X `v0.1.0` has completed its internal security audit, remediation program (Phases 1–3), release hygiene (Phase 4), and Secure Digital Core & Operational Readiness hardening (Phase 5) covering API authentication, least-privilege permissions, authorized device governance, controlled tool execution, agent communication hardening, tamper-evident operational auditing, Firestore security rules, and dependency vulnerability management.

**Important Disclosure**: Local, PostgreSQL, and official Firebase Rules Emulator verification is complete, but **live external cloud verification has not yet been performed**. Do not treat `v0.1.0` as production-certified until all items in [Section 6 (External Cloud Verification Requirements)](#6-external-cloud-verification-requirements) are completed in your target cloud environment.

---

## 2. Implemented Security Controls (Phases 1–5)

### Authentication, Authorization & Rate Limiting
* **Verified Firebase JWT Enforcement**: All sensitive AI, compute, research, dataset, Sentinel, VisionBench, Voice, Discovery, and Multi-Agent API endpoints require cryptographically verified Firebase ID tokens (`requireVerifiedFirebaseUser`).
* **Deny-by-Default Admin RBAC**: Privileged endpoints (`/api/quantum-shield/*` admin views, `/api/integrations/kaggle/*` admin controls) require verified Firebase Auth custom admin claims (`admin: true` or `role: "admin"`), optionally supplemented by explicit server-side `GOD_ADMIN_EMAILS` / `GOD_ADMIN_UIDS`. Denied admin attempts emit structured audit records.
* **Shared Durable Rate Limiting**: Per-UID rate limits (`25 req/min` default on core APIs + dedicated endpoint throttles) persist in `SecurityStateStore` (PostgreSQL or Firestore in production).

### Data Isolation & Firestore Rules
* **22-Entity Strict User Isolation**: `firestore.rules` covers all 22 entities defined in `firebase-blueprint.json` with a global default-deny catch-all (`match /{document=**}`).
* **Official Emulator Validation**: All 22 entities are verified against the official Firebase Firestore Rules Emulator (`npm run test:rules` — 13 test suites, 0 failures) and ESLint security rules (`npm run lint:rules` — 0 errors/warnings).
* **No Cross-Tenant Admin Backdoor**: Standard cross-tenant reads/writes and `{ admin: true }` cross-tenant attempts against private user workspaces (`UserProfile`, `PrivateAccount`, `Conversation`, etc.) are explicitly rejected.
* **Immutability & Anti-Tampering**: Audit logs, messages, research reports, heartbeats, discovery runs, and agent outputs are immutable once created; shadow-field injection (`isAdmin: true`), forged timestamps, oversized payloads, path ID poisoning, and built-in agent deletion are denied.

### Cryptography & Quantum Shield
* **Post-Quantum Primitives**: Hybrid ML-KEM-768 and ML-DSA-65 (`@noble/post-quantum`) with enforced agent identity expiration across signing and verification paths.
* **Fail-Closed Cloud KMS**: In `NODE_ENV=production`, startup aborts unless `GOD_KMS_KEY_RESOURCE` is configured and reachable via Google Cloud KMS, and durable shared storage (`postgres` or `firestore`) is active.
* **Minimal Public Health Surface**: `GET /api/quantum-shield/health` returns minimal health metadata only; operator emails, audit entries, agent identities, and KMS key details require verified admin authorization.

### Database Integrity, Webhooks & Emergency Stop
* **PostgreSQL Fail-Closed TLS**: Production defaults to `SQL_SSL_MODE="verify-full"` and refuses to boot if `SQL_SSL_MODE="disable"` is requested over TCP.
* **Atomic Enrollment Redemption**: Sentinel enrollment tokens are redeemed via atomic conditional SQL (`UPDATE ... WHERE used_at IS NULL`) to block concurrent replay.
* **Tenant-Isolated Incident Updates**: Sentinel incident mutations validate tenant ownership and handle concurrent conflicts cleanly.
* **Server-Backed Emergency Stop**: Authoritative Emergency Stop state is persisted in PostgreSQL (`securityPolicyRepository`) and enforced server-side across protected routes; client-supplied `emergencyStop` request fields are never trusted.
* **Kaggle Webhook Integrity**: Strict raw-body HMAC-SHA256 verification (`X-GOD-Signature`), timestamp/nonce replay headers (`X-GOD-Timestamp`, `X-GOD-Request-Id`), and persistent PostgreSQL deduplication across restarts.

### HTTP Security Headers & SSRF Defenses
* **Content-Security-Policy (CSP)**: Strict policy scoped to required Gemini, Firebase, Google Fonts, camera, and voice origins without breaking legitimate integrations.
* **Explicit CORS Allowlist**: Wildcard `*` origins with credentials are rejected; only explicitly configured origins (`GOD_CORS_ALLOWED_ORIGINS` + valid `APP_URL`) are permitted (`403` on disallowed origins).
* **Permissions-Policy & Hardening**: Enforces `microphone=(self)`, disables `x-powered-by`, and sets `X-Content-Type-Options`, `Referrer-Policy`, and HSTS headers.
* **SSRF Hardening**: GIN/GRI web, `robots.txt`, DNS, and website inspectors block private IPv4/IPv6 ranges, loopback, link-local, and metadata endpoints.

### Phase 5 — Secure Digital Core & Operational Readiness Controls
* **Centralized Identity & Least-Privilege Permission Core (`/api/digital-core/*`)**: Requires cryptographically/server-verified principal identities (rejecting self-declared claims), enforces time-bounded tenant-scoped canonical grants (`dc_permission_grants`), blocks agent/device self-granting and privilege escalation, and enforces atomically consumed single-use human approvals (`dc_human_approvals`) for `state_changing`, `destructive`, and `sensitive` operations (`critical` risk requires verified admin approval).
* **Authorized Device Registry (Zero Automatic Access, Zero Hardware Actuation)**: Supports 7 device classes (`personal_computer`, `mobile_device`, `esp32`, `raspberry_pi`, `camera_sensor`, `printer_3d`, `robotics_hardware`) via explicit owner-authorized, single-use, atomically redeemed enrollment tokens. Stores SHA-256 credential hashes and optional mTLS fingerprints only, rejects prohibited auto-access or hardware-actuation capabilities, and cascades revocation to device permissions on revocation/removal.
* **Controlled Tool Execution Gateway**: Permanently prohibits arbitrary shell/command tools (`bash`, `shell`, `exec`, `spawn`, `eval`, `hardware_actuate`, etc.), validates strict schemas with unknown-key rejection, enforces filesystem path confinement and public-network SSRF checks, enforces hard timeouts and output byte limits, and records every invocation and denial in `dc_tool_executions` and `dc_audit_events`.
* **Hardened Agent Communication Control Plane**: Enforces structured `AgentMessageEnvelope` validation, rejects self-escalation payloads, verifies native agent ML-DSA-65 identities without swallowing revoked/expired errors, blocks duplicate in-flight/replayed tasks, and isolates specialist step timeouts and retries.
* **Append-Only Hash-Chained Audit Ledger**: Records auth failures, admin denials, permission changes, approvals, device lifecycle events, agent executions, tool calls, sensitive data access, privacy blocks, and Emergency Stop changes into `dc_audit_events` with SHA-256 chaining (`GET /api/digital-core/audit/verify` for admins) and automatic secret/token scrubbing.
* **Emergency Stop Safe Shutdown & Admin-Only Reset**: Persisted in PostgreSQL across restarts, immediately cancels active in-flight missions (`abortActiveMissionsForEmergencyStop`), blocks sensitive operations with `423 Locked`, audits every activation/reset/denied reset, and restricts reset (`engaged: false`) strictly to verified administrators (`403` for non-admins). **Physical Safety Note**: Software Emergency Stop does **NOT** guarantee physical safety for future robots or physical hardware.
* **Privacy & External Egress Guardrails**: `evaluateExternalEgressPolicy` blocks `restricted_secret` egress unconditionally, blocks unconfigured external services, and requires explicit owner authorization before transmitting `personal_device_private` or `workspace_general` data externally.

---

## 3. Supported Versions

| Version | Security Support | Status |
|---|---|---|
| `0.1.0` (RC) | Active security fixes | Security-reviewed release candidate (pending external cloud verification) |
| `< 0.1.0` | Unsupported | Pre-audit development snapshots |

---

## 4. Dependency Security Status

### Node.js Runtime & Tooling (`bun audit`)
Phase 3 resolved **11 of 12** initial advisories (eliminating all Critical, High, and Low advisories):
* **Resolved**: `cross-spawn` (`7.0.6` → `7.1.2`), `@grpc/grpc-js` (via `firebase` `13.4.0` → `13.5.0`), `websocket-driver` (`0.8.0` → `0.8.3`, plus `firebase-admin` `14.5.1` → `14.6.0`), `minimatch` (`11.0.9` → `11.0.13`).
* **Remaining Unresolved Advisory (1 Moderate — Intentionally Retained, Not Suppressed)**:
  * `esbuild@0.18.20` (`GHSA-67mh-4wv8-2f99` — esbuild dev server CORS) via `drizzle-kit@0.31.11 > @esbuild-kit/esm-loader@2.6.5 > @esbuild-kit/core-utils@3.3.2`.
  * **Risk Context**: `drizzle-kit` is already at latest stable (`0.31.11`) and pins `esbuild@~0.18.20`. Production bundling (`vite`) and TypeScript execution (`tsx`) use patched `esbuild@0.25+`/`0.28+`. `drizzle-kit` is an offline schema migration CLI and does not expose an esbuild dev server in production. Do not run `drizzle-kit` in untrusted network contexts, and upgrade once upstream removes `@esbuild-kit/core-utils`.

### Production Sentinel Agents (Python & Go)
* `sentinel-agent/god_sentinel_agent.py` (Python 3.11) and `sentinel-agent/SentinelAgent.go` (Go 1.22) use **zero third-party dependencies** (**0 known dependency vulnerabilities**).

### Offline Colab Training Notebooks (Not Installed on Server)
* `notebooks/godx_llm_v02_qwen25_3b_qlora_colab.ipynb` pins PyPI packages with known public advisories in OSV:
  * `transformers==4.47.1` (44 OSV advisories)
  * `datasets==3.2.0` (2 OSV advisories: `GHSA-379c-qx7v-6h59`, `PYSEC-2026-3716`)
  * `accelerate==1.2.1` (2 OSV advisories: `GHSA-4j2p-28q2-5m79`, `PYSEC-2026-3804`)
* These packages are **never installed** on the GOD-X server. Upgrade all three pins to patched releases before running any Colab GPU training job.

---

## 5. Reporting a Vulnerability

Please do **not** open public GitHub issues for unpatched security vulnerabilities.
1. Report privately to the Osira Tech / GOD-X maintainers via GitHub Security Advisories (Private Vulnerability Reporting) or direct maintainer contact.
2. Include affected module/route, reproduction steps, impact assessment, and any suggested remediation.
3. Never include real API keys, production tokens, or private user data in reports.

---

## 6. External Cloud Verification Requirements (Pre-Production Gate)

Before declaring any GOD-X deployment production-ready, operators must perform and record live verification of:
1. **Firestore Rules Deployment**: Review and deploy `firestore.rules` to the target Firebase project and verify live Firebase Auth Google OAuth JWT validation.
2. **GCP Cloud KMS**: Provision a production key ring/key, set `GOD_KMS_KEY_RESOURCE`, configure least-privilege IAM, and verify startup succeeds with `NODE_ENV=production` and zero dev-fallback activity.
3. **Cloud SQL PostgreSQL TLS**: Verify `SQL_SSL_MODE=verify-full` with production CA bundle (`SQL_SSL_CA` / `SQL_SSL_CA_PATH`) or verified Cloud SQL Unix socket connector.
4. **Secrets & CORS**: Provision `GEMINI_API_KEY`, `GOD_INGEST_TOKEN`, `SQL_PASSWORD`, `GOD_CORS_ALLOWED_ORIGINS`, and `GOD_ADMIN_EMAILS`/custom claims via Secret Manager.
5. **Container Validation**: Build, scan, and smoke-test a Docker image on a Docker-enabled host/CI runner prior to Cloud Run rollout.
6. **Live End-to-End Integration**: Verify live Gemini API quotas/streaming, Sentinel agent enrollment over HTTPS, and live Kaggle HMAC webhook delivery against the deployed service.
