# ∞ GOD-X — AI Intelligence Platform (`v0.1.0` Release Candidate)

<div align="center">

<img src="assets/D5F4CAE8-8D05-4657-BCFE-C8F068E71307.gif" width="100%" alt="GOD-X AI Platform Animation" />

### Build Intelligence. Test Reality. Improve AI.

**An Integrated AI Research, Visual Evaluation, Multi-Agent & Defensive Cybersecurity Platform**

Developed by **Osira Tech**

[Architecture](ARCHITECTURE.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [VisionBench Pro](visionbench-submission/README.md)

</div>

---

<div align="center">
<img src="assets/IMG_4956.jpeg" width="100%" alt="GOD-X AI Intelligence Platform Overview" />
</div>

## Release Status Disclosure

> **GOD-X `v0.1.0` is a security-reviewed release candidate with Phase 5 Secure Digital Core hardening, NOT yet verified for live external cloud production deployment.**
>
> All application security hardening (Phases 1–5), 22-entity Firestore security rules emulator validation, local PostgreSQL transactional tests, and automated regression suites pass locally. However, live external cloud verification (production Firebase Auth/Firestore rules deployment, live GCP Cloud KMS IAM signing/envelope encryption, Cloud SQL production TLS verification, live Gemini end-to-end quota/latency checks, and container image build validation) remains pending. Software Emergency Stop halts digital workflows only and does **not** guarantee physical safety for future robots or hardware. See [SECURITY.md](SECURITY.md) for the complete external cloud checklist.

---

## Model & Research Disclosures

GOD-X maintains strict provenance separation between authored data, deterministic oracles, external model inference, and future training work:

1. **No Custom Trained Model Weights Exist Yet**: GOD-X `v0.1.0` does **not** ship custom-trained or fine-tuned LLM weights. Conversational, voice, research, and vision inference features rely on external Google Gemini API calls when `GEMINI_API_KEY` is configured server-side.
2. **Authored Datasets vs. Training Artifacts**: The `MY LLM` (`src/godx-llm/`) workspace contains **1,000 original-authored defensive cybersecurity and systems engineering records** (24 preserved v0.1 seed records + 976 v0.2 expansion records across 12 domains, Apache-2.0, zero scraped third-party datasets), deterministic `75% / 12.5% / 12.5%` train/validation/test splitting, automated quality/PII/contradiction checks, and prepared QLoRA Colab notebooks (`notebooks/`). GPU fine-tuning has **not** been executed.
3. **Oracle-Verified Tasks vs. Live Model Evaluations (VisionBench Pro)**: VisionBench Pro (`src/visionbench/`) deterministically generates synthetic top-down warehouse scenes and computes ground-truth answers using an independent geometric oracle (zero LLM involvement). In the bundled `v2.0.0` snapshot (`seed=20261206`):
   * **24 deterministic PNG scenes** (`800×600`, `40px/m`)
   * **344 candidate tasks audited** by the geometric oracle
   * **284 oracle-verified valid tasks** across **12/12 reasoning categories** (`60` ambiguous/invalid candidates rejected; `17.4%` ambiguity rejection rate, `0.9%` invalid question rate)
   * **24 live Gemini Vision (`gemini-4-hydrogen`) evaluations** completed across **3 scenes** (`vb-scene-001` [12 tasks], `vb-scene-002` [11 tasks], `vb-scene-003` [1 task]) using PNG images and question text only (zero metadata leakage): **24/24 correct under scoring tolerance** (**23/24 exact matches** + 1 distance estimate within `±0.75m`).
   * **Important**: The remaining **260 of 284** oracle-verified tasks have **not** yet undergone live model evaluation. The 100% tolerance-adjusted score reflects only the 24-task / 3-scene sample subset.
4. **Offline Colab Notebook Dependency Advisories**: `notebooks/godx_llm_v02_qwen25_3b_qlora_colab.ipynb` is an offline training notebook not installed on the GOD-X runtime server. Pinned PyPI packages inside that notebook (`transformers==4.47.1`, `datasets==3.2.0`, `accelerate==1.2.1`) have known public security advisories in OSV and must be upgraded before executing Colab training runs. See [SECURITY.md](SECURITY.md#4-dependency-security-status) for details.

---

## Module Capability & Maturity Matrix

| Subsystem | Primary Code / Routes | Persistence & External Dependencies | Current Maturity | Verification Basis |
|---|---|---|---|---|
| **AI Chat & GOD Core** | `src/views/ChatView.tsx`, `src/server/chatRoutes.ts` (`/api/god-core/*`) | Firestore user workspaces, server-side Gemini SSE streaming | **Implemented (Auth-Gated)** | Automated SSE lifecycle tests + live local Express checks (live Gemini requires `GEMINI_API_KEY`) |
| **Voice AI Presence** | `src/views/VoicePresenceView.tsx`, `src/server/voiceRoutes.ts` (`/api/voice/*`) | Gemini multimodal speech/TTS + browser microphone (`Permissions-Policy: microphone=(self)`) | **Implemented (Auth-Gated)** | Route auth/rate-limit checks + unit tests (live speech requires `GEMINI_API_KEY`) |
| **VisionBench Pro** | `src/visionbench/*`, `src/server/visionBenchRoutes.ts` (`/api/visionbench/*`), `src/views/VisionBenchView.tsx` | Pure TypeScript deterministic PNG renderer + geometric oracle + optional live Gemini Vision | **Implemented & Tested (Sample Live Eval)** | Deterministic unit/oracle/exporter tests + 24-task / 3-scene live `gemini-4-hydrogen` snapshot |
| **Sentinel Defensive Monitoring** | `src/server/sentinelRoutes.ts` (`/api/sentinel/*`), `sentinel-agent/` (Python & Go agents), `src/db/` | Cloud SQL PostgreSQL (atomic enrollment token redemption, tenant-isolated incidents) | **Implemented & DB-Tested** | Live local PostgreSQL regression tests + 7 Python `unittest` checks; production host fleet deployment pending |
| **Quantum Shield** | `src/server/quantumShieldCrypto.ts`, `src/server/quantumShieldRoutes.ts` (`/api/quantum-shield/*`), `src/server/kms/` | ML-KEM-768 / ML-DSA-65 (`@noble/post-quantum`), Cloud KMS envelope encryption, Postgres/Firestore durable security state | **Implemented (Fail-Closed in Prod)** | Unit + Phase 1–3 regression tests with local KMS dev adapter; live GCP Cloud KMS IAM verification pending |
| **Emergency Stop** | `src/server/emergencyStopRoutes.ts` (`/api/system/emergency-stop`), `src/db/securityPolicyRepository.ts` | Server-backed PostgreSQL policy store (admin-only reset, safe-shutdown mission cancellation, ignores untrusted client flags) | **Implemented & DB-Tested (Digital Only)** | Live local PostgreSQL enforcement, restart persistence, safe shutdown & admin-only reset tests (does not guarantee physical robot safety) |
| **Secure Digital Core (Phase 5)** | `src/server/digitalCore/*` (`/api/digital-core/*`) | PostgreSQL (`dc_*` tables): least-privilege permissions, single-use human approvals, authorized device registry (7 types), controlled tool gateway, hash-chained audit ledger, privacy egress guard | **Implemented & DB-Tested (No Hardware Actuation)** | Phase 5 negative security, atomic enrollment, tool timeout/cap, escalation block & audit hash-chain tests |
| **Multi-Agent Engine** | `src/server/multiAgentOrchestrator.ts`, `src/server/multiAgentRoutes.ts` (`/api/agents/*`), `src/views/AgentCommandView.tsx` | Firestore agent configs/missions/approvals + ML-DSA-65 verified envelopes, dedupe, timeout/retry + Gemini API | **Implemented (Supervised Orchestration)** | Auth/route checks, Phase 5 communication bus & safe-shutdown tests + Firestore emulator rules coverage |
| **GOD-X LLM (`MY LLM`)** | `src/godx-llm/*`, `src/server/godxLlmRoutes.ts` (`/api/godx-llm/*`), `notebooks/` | 1,000 original-authored records, deterministic audit/split pipeline, offline QLoRA notebooks | **Dataset & Prep Only (No Custom Weights)** | Automated dataset/audit/split unit tests; operator review & GPU fine-tuning not started |
| **GIN & GRI Research** | `server.ts` (`/api/gin/*`, `/api/gri/*`), `src/server/ginBrain.ts`, `src/server/griConnectors.ts` | SSRF-hardened public HTTP/robots/DNS/CT inspection, NVD/CISA KEV, Gemini search grounding | **Implemented (Auth & E-Stop Gated)** | SSRF/validation unit tests + auth & emergency-stop regressions |
| **Autonomous Discovery** | `src/server/discoveryRoutes.ts` (`/api/discovery/*`), `src/views/AutonomousDiscoveryView.tsx` | Firestore discovery runs + optional read-only GCP Cloud Asset token | **Implemented (Optional Cloud Read-Only)** | Unit + auth-boundary tests; live GCP Cloud Asset scan requires operator token |
| **Kaggle Research Lab** | `src/server/kaggleRoutes.ts` (`/api/integrations/kaggle/*`), `src/views/KaggleLabView.tsx` | PostgreSQL persistent deduplication + raw-body HMAC-SHA256 & replay headers | **Implemented (Admin & HMAC Gated)** | Phase 1–2 raw-body HMAC, replay rejection & restart-persistence tests |
| **Knowledge Graph** | `src/views/KnowledgeGraphView.tsx`, Firestore `KnowledgeNode` entity | User-scoped Firestore graph + D3 visualization | **Implemented (User-Isolated)** | Official Firestore Rules Emulator verification + UI render check |

---

## Installation & Configuration Guide

### Prerequisites

* **Node.js**: `v22+` (verified on `v22.23.5`)
* **Package Manager**: `bun` (`1.4+`) or `npm` (lockfile maintained in `bun.lock`)
* **Python 3**: `3.11+` (optional — for running Sentinel Python agent and tests; standard library only)
* **Java (OpenJDK 21+) & Firebase CLI**: Required only to run the official Firestore Rules Emulator suite (`npm run test:rules`)
* **PostgreSQL 15+**: Recommended for Sentinel, Emergency Stop, Kaggle persistence, and durable Quantum Shield state

### 1. Clone and Install

```bash
git clone https://github.com/DIVYANSH327/God-ai-.git
cd God-ai-
bun install --frozen-lockfile
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env` and set values privately (never commit `.env` or secrets):

```bash
cp .env.example .env
```

Minimum variables for local development:

```env
NODE_ENV="development"
PORT="3000"
APP_URL="http://localhost:3000"
GEMINI_API_KEY="your_server_side_gemini_key"
```

Additional variables required for **production** (`NODE_ENV="production"` enforces fail-closed startup):

* `GOD_KMS_KEY_RESOURCE` — Google Cloud KMS CryptoKey resource name (startup aborts if missing/unreachable)
* `GOD_SECURITY_STATE_BACKEND` — `"auto"`, `"postgres"`, or `"firestore"` (`"development_memory"` is rejected in production)
* `SQL_HOST`, `SQL_PORT`, `SQL_DB_NAME`, `SQL_USER`, `SQL_PASSWORD`, and `SQL_SSL_MODE="verify-full"` (TCP without TLS is rejected in production)
* `GOD_CORS_ALLOWED_ORIGINS` — explicit comma-separated origins (wildcards `*` are rejected)
* `GOD_INGEST_TOKEN` & `GOD_INGEST_STRICT_REPLAY="true"` — for Kaggle webhook HMAC/replay validation
* `GOD_ADMIN_EMAILS` / `GOD_ADMIN_UIDS` (optional supplement to cryptographically verified Firebase Auth admin custom claims)

See [.env.example](.env.example) for the complete annotated variable reference.

### 3. Run Locally

```bash
# Development server (Express + Vite middleware on http://localhost:3000)
npm run dev

# Production build & start
npm run build
NODE_ENV=production npm start
```

### 4. Run Verification Suites

```bash
npm test              # 159 TypeScript unit & security regression tests (Phases 1–5)
npm run test:rules    # 13 official Firebase Firestore Rules Emulator tests (all 22 entities)
npm run lint:rules    # ESLint Firebase Security Rules audit
npm run test:python   # 7 Python Sentinel agent tests
npm run lint          # TypeScript strict typecheck (tsc --noEmit)
npm run build         # Production Vite bundle build
bun audit             # Dependency vulnerability audit
```

---

## Documentation Index

* **[ARCHITECTURE.md](ARCHITECTURE.md)** — Full-stack architecture, persistence boundaries, API surface, security layers, and deployment requirements
* **[SECURITY.md](SECURITY.md)** — Implemented Phase 1–3 security controls, Firestore rules scope, dependency audit status, and external cloud checklist
* **[CHANGELOG.md](CHANGELOG.md)** — Version history and audit milestones for `v0.1.0`
* **[CONTRIBUTING.md](CONTRIBUTING.md)** — Local workflows, security non-negotiables, dataset honesty standards, and pull request checklist
* **[visionbench-submission/README.md](visionbench-submission/README.md)** — VisionBench Pro methodology, validation report, dataset card, and reproducibility commands
* **[QUANTUM_SHIELD_DEPLOYMENT.md](QUANTUM_SHIELD_DEPLOYMENT.md)** & **[GOD_SENTINEL_DEPLOYMENT.md](GOD_SENTINEL_DEPLOYMENT.md)** — Subsystem operational deployment notes

---

<div align="center">

**∞ GOD-X (`v0.1.0`) — Developed by Osira Tech**

</div>
