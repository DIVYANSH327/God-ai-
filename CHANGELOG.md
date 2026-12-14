# Changelog

All notable changes to **GOD-X** are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

---

## [0.1.0] — Release Candidate (2026-12-13)

> **Status**: Security-reviewed release candidate. All automated local, PostgreSQL, and official Firebase Firestore Rules Emulator checks pass. Live external cloud verification (Firebase project deployment, GCP Cloud KMS IAM, Cloud SQL production TLS, Docker image build, and live end-to-end cloud smoke tests) remains pending.

### Added
* **Unified GOD-X Platform Core**: React 19 + TypeScript + Vite 8 + Express 4 full-stack command workspace covering AI Chat, Voice Presence, VisionBench Pro, Sentinel, Quantum Shield, Multi-Agent Engine, GOD-X LLM (`MY LLM`), GIN, GRI, Autonomous Discovery, Kaggle Lab, and Knowledge Graph.
* **Chat Streaming Reliability**: Fixed SSE response-disconnect lifecycle handling in Express (`res.on('close')` / `AbortController`) so Gemini streaming runs reliably to completion without premature cancellation on request-body end.
* **VisionBench Pro (`v2.0.0`)**: Deterministic warehouse robotics visual task factory with pure-TypeScript PNG renderer (`node:zlib`), independent geometric answer oracle across 12 reasoning categories, ambiguity filtering (`344` candidates → `284` verified tasks, `60` rejected), zero-leakage Gemini Vision adapter (`24` live `gemini-4-hydrogen` sample evaluations across 3 scenes: `vb-scene-001` [12], `vb-scene-002` [11], `vb-scene-003` [1]), error taxonomy (8 classes), and JSON/JSONL/CSV/Markdown/PNG exporters.
* **GOD-X LLM Dataset & Training Preparation (`v0.1` → `v0.2`)**: Authored `1,000` original defensive cybersecurity and systems engineering records (`24` preserved v0.1 seed + `976` v0.2 expansion across 12 domains, Apache-2.0), deterministic `75/12.5/12.5` splits, automated duplicate/PII/contradiction/technical-consistency audit checks, local TF-IDF retrieval, and offline Google Colab QLoRA notebook preparation (**no custom trained model weights exist yet**).
* **Phase 1 — Critical Security Hardening**:
  * Enforced verified Firebase user authentication and rate limiting on all VisionBench and GOD-X LLM endpoints.
  * Restricted `/api/quantum-shield/health` public responses to minimal health metadata; gated sensitive audit logs, operator emails, agent identities, and KMS metadata behind verified admin authorization.
  * Hardened Kaggle webhook ingestion with mandatory raw-body HMAC-SHA256 (`X-GOD-Signature`) and timestamp/request-ID replay rejection when strict mode is enabled.
  * Enforced agent identity expiration across Quantum Shield verification and signing paths.
* **Phase 2 — Production Stability, Database Integrity & Security Headers**:
  * Fixed Express 4 production SPA fallback routing while preserving structured `404` JSON for unknown `/api/*` routes.
  * Made Sentinel enrollment token redemption atomic in PostgreSQL (`WHERE used_at IS NULL`) to prevent concurrent reuse.
  * Enforced tenant ownership and conflict handling on Sentinel incident updates.
  * Implemented authoritative server-backed Emergency Stop persistence in PostgreSQL (ignoring untrusted client flags).
  * Added production-hardened Content-Security-Policy (CSP), explicit non-wildcard CORS origin allowlist, and corrected `Permissions-Policy` (`microphone=(self)`).
  * Enforced fail-closed PostgreSQL TLS policy (`verify-full` default in production; rejects `disable` over TCP).
* **Phase 3 — Security Assurance, Firestore Rules Validation & Dependency Audit**:
  * Replaced mock Firestore rules tests with official Firebase Firestore Rules Emulator tests (`@firebase/rules-unit-testing`) covering all **22 entities** in `firebase-blueprint.json` plus global default-deny (`firebase.json`, `firestore.rules.test.ts`, `npm run test:rules`) without weakening `firestore.rules`.
  * Remediated **11 of 12** Node.js dependency advisories (`cross-spawn`, `@grpc/grpc-js` via `firebase` `13.5.0`, `websocket-driver`, `minimatch`, and `firebase-admin` `14.6.0`), reducing `bun audit` findings to `0 Critical, 0 High, 1 Moderate, 0 Low`.
  * Audited Sentinel Python/Go agents (`0` third-party dependencies / `0` advisories) and documented OSV advisories in offline Colab notebook pins (`transformers==4.47.1`, `datasets==3.2.0`, `accelerate==1.2.1`).
* **Phase 4 — Release Preparation & Documentation Hygiene**:
  * Updated `package.json` (`name: "god-x"`, `version: "0.1.0"`, added `test`, `test:rules`, `test:python`, `lint:rules` scripts) and synchronized `bun.lock`.
  * Removed broken 1-byte placeholder asset `assets/godx-visionbench-demo.gif`.
  * Corrected VisionBench Pro documentation counts across `README.md` and `visionbench-submission/*.md` to reflect exact verified v2.0.0 metrics (`284` verified tasks across `12` categories; `24` live Gemini evaluations across `3` scenes).
  * Added `ARCHITECTURE.md`, `SECURITY.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, refreshed `README.md`, and verified `.env.example` against all codebase environment variables.
* **Phase 5 — Secure Digital Core & Operational Readiness**:
  * Extended PostgreSQL schema (`src/db/schema.ts`) with 6 Digital Core governance tables: `dc_permission_grants`, `dc_human_approvals`, `dc_device_enrollment_tokens`, `dc_authorized_devices`, `dc_tool_executions`, and `dc_audit_events`.
  * Implemented Centralized Identity & Permission Core (`src/server/digitalCore/identityPermissionCore.ts`) with zero-trust principal verification (rejecting self-declared identities), least-privilege time-bounded grants, privilege-escalation/cross-tenant blocking, and single-use atomically consumed human approvals.
  * Implemented Authorized Device Registry (`src/server/digitalCore/deviceRegistry.ts`) supporting 7 device types (`personal_computer`, `mobile_device`, `esp32`, `raspberry_pi`, `camera_sensor`, `printer_3d`, `robotics_hardware`) via explicit owner-authorized single-use atomic token redemption, SHA-256 credential hashing, optional mTLS fingerprints, cascade revocation, zero automatic personal-device access, and zero hardware actuation.
  * Implemented Controlled Tool Execution Gateway (`src/server/digitalCore/toolExecutionGateway.ts`) blocking arbitrary command/shell tools, validating strict schemas, enforcing path confinement & SSRF network restrictions, separating read-only vs state-changing/destructive/sensitive actions, enforcing timeouts & output byte caps, and logging every execution.
  * Hardened Multi-Agent Orchestration (`src/server/digitalCore/agentCommunicationBus.ts`, `src/server/multiAgentOrchestrator.ts`) with correlation IDs, `AgentMessageEnvelope` validation, ML-DSA-65 verification without silent error swallowing, duplicate-task prevention, per-step timeout/retry isolation, and Emergency Stop safe-shutdown mission cancellation (`abortActiveMissionsForEmergencyStop`).
  * Implemented Append-Only Tamper-Evident Audit Ledger (`src/server/digitalCore/auditLedger.ts`) with SHA-256 hash chaining, automatic secret/token scrubbing, and auth-failure (`onAuthFailure`) / admin-denial (`onAdminDenied`) logging, plus Privacy & External Egress Boundary enforcement (`src/server/digitalCore/privacyBoundary.ts`).
  * Strengthened Emergency Stop (`src/server/emergencyStopRoutes.ts`) to enforce **admin-only reset**, trigger safe-shutdown cancellation of active digital missions, persist across restarts, and audit every activation, reset, and denied reset.

### Known Limitations
* No custom trained GOD-X LLM weights exist yet.
* Only `24` of `284` VisionBench Pro oracle-verified tasks (`3` of `24` scenes) have undergone live Gemini Vision evaluation.
* Software Emergency Stop halts digital GOD-X workflows only and does **not** guarantee physical safety for future robots or physical hardware.
* Phase 5 authorizes device registration and metadata/telemetry governance only; automatic personal-device access and physical hardware actuation are intentionally excluded.
* `1` moderate transitive advisory (`drizzle-kit` → `esbuild@0.18.20`, `GHSA-67mh-4wv8-2f99`) remains upstream.
* No `Dockerfile` is bundled yet because Docker/Podman was unavailable in the audit environment to build and validate container images.
* External cloud verification (Firebase project rules deployment, GCP Cloud KMS IAM, Cloud SQL production TLS, and live cloud smoke tests) remains pending.
