# GOD-X Architecture (`v0.1.0`)

This document describes the implemented architecture of **GOD-X v0.1.0** as verified in the repository. Planned capabilities are explicitly distinguished from implemented components.

---

## 1. High-Level System Topology

```text
Browser Client (React 19 + TypeScript + Tailwind CSS v4 + D3)
  │  • Firebase Client Auth (Google Sign-In -> Verified ID Token Bearer JWT)
  │  • Direct user-scoped Cloud Firestore reads/writes (enforced by 22-entity firestore.rules)
  │  • Authenticated HTTPS / SSE requests to Express `/api/*`
  ▼
Express 4 Application Server (`server.ts`, Port 3000)
  │  • Security Headers Middleware (CSP, HSTS, Permissions-Policy, Referrer-Policy, X-Content-Type-Options)
  │  • Explicit CORS Origin Allowlist Middleware (no wildcard with credentials)
  │  • Firebase Admin JWT Verification (`requireVerifiedFirebaseUser` / `requireVerifiedAdmin`)
  │  • Shared Durable Per-UID Rate Limiter (`SecurityStateStore`)
  │  • Server-Backed Emergency Stop Guard (`securityPolicyRepository`)
  │
  ├── /api/god-core/*               -> Chat classification & SSE streaming (`chatRoutes.ts`, `providers.ts`)
  ├── /api/voice/*                  -> Speech / voice AI workflows (`voiceRoutes.ts`)
  ├── /api/visionbench/*            -> Deterministic warehouse benchmark factory & Gemini eval (`visionBenchRoutes.ts`)
  ├── /api/sentinel/*               -> Defensive telemetry, atomic enrollment, tenant-isolated incidents (`sentinelRoutes.ts`)
  ├── /api/quantum-shield/*         -> ML-KEM-768 / ML-DSA-65, KMS envelope crypto, admin audit (`quantumShieldRoutes.ts`)
  ├── /api/system/emergency-stop    -> Authoritative kill switch (admin-only reset + safe shutdown, `emergencyStopRoutes.ts`)
  ├── /api/digital-core/*           -> Identity/permissions, approvals, device registry, controlled tools, audit (`src/server/digitalCore/`)
  ├── /api/godx-llm/*               -> 1,000-record dataset audit, search & offline QLoRA artifacts (`godxLlmRoutes.ts`)
  ├── /api/agents/*                 -> Hardened multi-agent orchestration with ML-DSA-65 envelopes & dedupe (`multiAgentRoutes.ts`)
  ├── /api/discovery/*              -> Autonomous discovery & optional GCP Cloud Asset read (`discoveryRoutes.ts`)
  ├── /api/integrations/kaggle/*    -> Raw-body HMAC + replay-protected Kaggle run ingestion (`kaggleRoutes.ts`)
  ├── /api/gin/* & /api/gri/*       -> SSRF-hardened web/robots/DNS/CT/CVE intelligence (`server.ts`)
  └── Dev: Vite Middleware / Prod: `mountProductionSpaFallback` (`dist/` + JSON 404 for unknown `/api/*`)
  │
  ├──► Cloud SQL PostgreSQL (`src/db/`, Drizzle ORM, fail-closed TLS in production)
  │      • Sentinel hosts, atomic enrollment tokens, tenant-scoped incidents, telemetry
  │      • Authoritative Emergency Stop policy table (persisted across restarts)
  │      • Persistent Kaggle run staging & replay deduplication
  │      • Durable Quantum Shield security state (rate limits, audit logs, nonces, agent identities)
  │      • Phase 5 Secure Digital Core (`dc_permission_grants`, `dc_human_approvals`,
  │        `dc_device_enrollment_tokens`, `dc_authorized_devices`, `dc_tool_executions`, `dc_audit_events`)
  │
  ├──► Cloud Firestore (`firestore.rules`, `firebase-blueprint.json` — 22 entities)
  │      • Per-user isolated workspaces (`users/{uid}/...`) with zero cross-tenant or admin PII backdoor
  │
  ├──► Google Cloud KMS (`src/server/kms/kmsProvider.ts`)
  │      • Envelope encryption key wrapping (required fail-closed in `NODE_ENV=production`)
  │
  └──► External AI & Intelligence APIs (Server-side only)
         • Google Gemini API (`@google/genai`) — Chat, Voice, VisionBench live eval, GIN/GRI, Multi-Agent
         • Public NVD CVE 2.0, CISA KEV, Certificate Transparency, DNS-over-HTTPS (GRI)
```

---

## 2. Core Architectural Boundaries

### 2.1 Frontend (`src/views/`, `src/components/`, `src/context/`)
* Single-page React 19 + TypeScript application bundled with Vite 8 and Tailwind CSS v4.
* Workspace state (`GodWorkspaceContext.tsx`) synchronizes authenticated user data with Firestore while routing all privileged AI, database, and security operations through `/api/*` with Firebase ID token `Authorization: Bearer <token>` headers.
* Private secrets (`GEMINI_API_KEY`, `SQL_PASSWORD`, `GOD_INGEST_TOKEN`, `GOD_KMS_KEY_RESOURCE`) are never prefixed with `VITE_` and never bundled into client JavaScript.

### 2.2 Express Runtime & SPA Fallback (`server.ts`, `src/server/httpSecurity.ts`)
* Startup executes fail-closed preflight checks before binding HTTP port 3000:
  1. `resolvePostgresTlsConfig(process.env)` rejects insecure PostgreSQL TLS modes (`disable` over TCP) in production.
  2. `initializeQuantumShieldAsync()` verifies durable shared `SecurityStateStore` (`postgres` or `firestore`) and live Google Cloud KMS connectivity in production.
* In development (`NODE_ENV !== 'production'`), Vite middleware serves the frontend and unknown `/api/*` routes return structured `404` JSON.
* In production (`NODE_ENV === 'production'`), `mountProductionSpaFallback` serves static files from `dist/`, returns `404` JSON for unmatched `/api/*` paths, returns `404` for missing static asset files, and falls back to `dist/index.html` for SPA navigation routes.

### 2.3 Persistence Architecture
| Data Store | Scope | Schema / Enforcement |
|---|---|---|
| **Cloud Firestore** | User-owned workspace entities (22 entities: profiles, private accounts, conversations, messages, tasks, audit events, research reports, knowledge graph, agent configs/missions/approvals, connector metadata) | `firebase-blueprint.json` + `firestore.rules` validated via official Firebase Firestore Rules Emulator |
| **PostgreSQL (Cloud SQL)** | Multi-tenant operational state: Sentinel agents/tokens/incidents, server-backed Emergency Stop policy, persistent Kaggle run deduplication, durable Quantum Shield security state | Drizzle ORM (`src/db/schema.ts`), atomic SQL transactions / conditional `WHERE used_at IS NULL`, fail-closed TLS (`src/db/postgresConfig.ts`) |

### 2.4 Quantum Shield & Cryptographic Posture (`src/server/quantumShieldCrypto.ts`)
* Hybrid post-quantum primitives via `@noble/post-quantum` (**ML-KEM-768** key encapsulation, **ML-DSA-65** digital signatures) and `@noble/hashes` (SHA-256 / HKDF).
* Envelope encryption integrates with `@google-cloud/kms` in production (`GOD_KMS_KEY_RESOURCE`), failing closed if misconfigured or unreachable. Local deterministic KMS fallback is restricted strictly to non-production environments.
* Public `/api/quantum-shield/health` exposes minimal operational health status only; audit logs, operator identifiers, agent identities, and KMS metadata require verified admin authorization (`requireVerifiedAdmin`).
* Agent identity expiration is enforced across signing and verification paths.

### 2.5 Sentinel Endpoint Agents (`sentinel-agent/`)
* Zero-third-party-dependency defensive telemetry collectors implemented in Python 3.11 (`god_sentinel_agent.py`) and Go 1.22 (`SentinelAgent.go`).
* One-time enrollment tokens are redeemed atomically in PostgreSQL using conditional `UPDATE ... WHERE used_at IS NULL` to prevent concurrent replay.
* Incident mutations enforce strict tenant ownership checks with conflict handling.

### 2.6 VisionBench Pro (`src/visionbench/`)
* Strict separation of concerns:
  1. **Scene Generator** (`sceneGenerator.ts`): Seeded Mulberry32 PRNG producing collision-free top-down warehouse geometry.
  2. **Pure TypeScript PNG Renderer** (`pngRenderer.ts`): Built-in `node:zlib` rasterizer (zero native binary dependencies).
  3. **Independent Geometric Oracle** (`questionOracle.ts`): Computes and re-verifies answers across 12 spatial/counting/distance/navigation categories purely from scene geometry and rejects ambiguous candidates.
  4. **Zero-Leakage Model Adapter** (`visionAdapters.ts`, `evaluator.ts`): Sends only rendered PNG bytes + question text to live Gemini Vision models; provides a clearly labeled offline simulated harness for pipeline testing.

### 2.7 GOD-X LLM Research Workspace (`src/godx-llm/`, `notebooks/`)
* Hosts the **1,000-record** original-authored defensive cybersecurity & systems engineering dataset (`v0.2`), deterministic `75/12.5/12.5` split generator, duplicate/PII/contradiction/technical-consistency audit pipeline, local TF-IDF knowledge retrieval, and offline Google Colab QLoRA training notebooks (`Qwen2.5-3B`).
* **Architectural Clarification**: No custom model weights have been trained or integrated into runtime inference. All live LLM responses currently route through the Gemini provider (`src/server/providers.ts`).

### 2.8 Phase 5 — Secure Digital Core & Operational Readiness (`src/server/digitalCore/`)
1. **Centralized Identity & Permission Core (`identityPermissionCore.ts`)**:
   * Verifies every agent (active, unexpired ML-DSA-65 identity in Quantum Shield), device (active SHA-256 credential / mTLS certificate reference in `dc_authorized_devices`), and server-verified integration. Self-declared identities are always rejected.
   * Enforces least-privilege canonical permissions (`dc_permission_grants`) with mandatory TTLs, tenant isolation, revocation, and prohibition of wildcard/shell/hardware-actuation grants. Agents and devices cannot self-grant permissions.
   * Enforces single-use, atomically consumed human approval (`dc_human_approvals`) for `state_changing`, `destructive`, and `sensitive` operations (`critical` approvals require verified administrators).
2. **Authorized Device Registry (`deviceRegistry.ts`)**:
   * Generalized registry supporting `personal_computer`, `mobile_device`, `esp32`, `raspberry_pi`, `camera_sensor`, `printer_3d`, and `robotics_hardware`.
   * Devices enroll **only** through explicit owner/admin-issued single-use tokens redeemed atomically (`WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()`). Only SHA-256 credential hashes and optional mTLS fingerprints are stored.
   * **Phase 5 Boundaries**: Automatic access to personal devices, files, cameras, microphones, or local networks is strictly prohibited, and physical hardware actuation is intentionally excluded. Revoking or removing a device cascades revocation to all active device permissions.
3. **Controlled Tool Execution Gateway (`toolExecutionGateway.ts`)**:
   * Permanently blocks arbitrary shell/command execution (`shell`, `bash`, `exec`, `spawn`, `eval`, `hardware_actuate`, etc.).
   * Enforces strict input schemas (rejecting unknown keys), filesystem path confinement (`assertSafeConfinedPath`), SSRF network target validation (`validatePublicNetworkTarget`), Emergency Stop enforcement, identity/permission/human-approval authorization, privacy egress checks, hard per-tool timeouts (`AbortController`), and serialized output byte caps.
   * Separates `read_only` tools from `state_changing`, `destructive`, and `sensitive` tools, recording every attempt in `dc_tool_executions` and `dc_audit_events`.
4. **Hardened Agent Communication Control Plane (`agentCommunicationBus.ts`, `multiAgentOrchestrator.ts`)**:
   * Propagates mission `correlationId` across dispatch, execution, and audit records.
   * Validates `AgentMessageEnvelope` schemas, validity windows, payload size limits, and rejects nested privilege-escalation keys (`grantPermission`, `elevateRole`, `bypassAuth`, `isAdmin`, etc.).
   * Signs and verifies native agent dispatches and results with Quantum Shield ML-DSA-65 without silently swallowing revoked/expired identity errors.
   * Enforces duplicate-task prevention (`claimTaskExecutionSlot`), per-step timeout + bounded retry (`executeWithTimeoutAndRetry`), failure isolation, and safe shutdown cancellation (`abortActiveMissionsForEmergencyStop`) when Emergency Stop activates.
5. **Append-Only Tamper-Evident Operational Audit Ledger (`auditLedger.ts`)**:
   * Persists SHA-256 hash-chained, monotonically ordered operational events in `dc_audit_events` with automatic scrubbing of Bearer tokens, API keys, private keys, and credentials (`scrubAuditText`, `scrubAuditObject`).
   * Covers authentication failures (`onAuthFailure`), admin denials (`onAdminDenied`), permission grants/revocations, human approvals, device enrollment/revocation/removal, agent execution/failures, tool invocations/denials/timeouts, sensitive data access, privacy egress denials, and Emergency Stop activation/reset.
   * Exposed read-only via `GET /api/digital-core/audit` (tenant-scoped) and `GET /api/digital-core/audit/verify` (admin-only hash-chain verification).
6. **Emergency Stop Safe Shutdown & Physical Safety Disclaimer (`emergencyStopRoutes.ts`)**:
   * Engaging Emergency Stop persists the policy in PostgreSQL across restarts, blocks new sensitive Digital Core and AI/security routes with `423 Locked`, and invokes `abortActiveMissionsForEmergencyStop` to cancel active in-flight missions cleanly.
   * **Admin-Only Reset**: Only verified administrators may reset (`engaged: false`) an active Emergency Stop (non-admin attempts return `403` and are audited).
   * **Physical Safety Disclaimer**: Software Emergency Stop halts digital GOD-X workflows only and **does NOT guarantee physical safety for future robots or physical hardware**, which will require independent hardware-level interlocks and certified physical E-stop circuits before any physical integration.
7. **Privacy & Data Boundaries (`privacyBoundary.ts`, `GET /api/digital-core/privacy-policy`)**:
   * **Local Browser**: Transient UI preferences and session state only; zero private API keys or server secrets.
   * **Cloud Firestore**: User-owned workspace entities (22 entities) strictly isolated by verified Firebase UID.
   * **Cloud SQL PostgreSQL**: Server-authoritative Sentinel, Quantum Shield, Emergency Stop, Kaggle deduplication, and Phase 5 Digital Core governance/audit tables storing SHA-256 credential hashes only.
   * **External AI & Public Intelligence Services**: Server-side Gemini API and public NVD/CISA/DNS/CT lookups only. `evaluateExternalEgressPolicy` permanently blocks `restricted_secret` payloads, blocks unconfigured external services, and blocks `personal_device_private` / `workspace_general` data unless explicit owner authorization is present.
   * **Retention & Deletion**: Mutable user workspace records can be deleted by owners within Firestore rules; device revocation/removal immediately invalidates credentials and cascades permission revocation; security audit ledgers remain append-only for accountability.

---

## 3. Container & Deployment Requirements (Dockerfile Status)

> **Why no `Dockerfile` is included in `v0.1.0`:** Phase 4 release hygiene permits adding a `Dockerfile` only if the container build and startup configuration can be validated. Because neither `docker` nor `podman` is available in this audit container, an unvalidated `Dockerfile` has intentionally **not** been added.

When building a container image in a Docker-enabled CI/CD environment (e.g., Google Cloud Build → Cloud Run):
* **Base image**: `node:22-slim` (matching verified Node.js `v22.23.5` runtime).
* **Build stage**: Install dependencies with lockfile integrity (`bun install --frozen-lockfile`), run `npm run lint` and `npm run build` to produce `dist/`.
* **Runtime stage**: Execute with `NODE_ENV=production` and `PORT=3000` (or Cloud Run `$PORT`), running `tsx server.ts` or compiled ESM output (note: verify whether `node server.ts` requires `--experimental-strip-types` or `tsx` on your target Node 22 minor release, as `server.ts` imports `.ts` modules directly).
* **Secrets & IAM**: Mount `GEMINI_API_KEY`, `SQL_PASSWORD`, and `GOD_INGEST_TOKEN` via Secret Manager; attach a Cloud Run service account with least-privilege `roles/cloudkms.cryptoKeyEncrypterDecrypter` and Cloud SQL Client IAM roles.
* **Healthcheck**: Target `GET /api/quantum-shield/health` or `GET /api/system/info`.
