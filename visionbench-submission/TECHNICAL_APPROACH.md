# GOD-X VisionBench — Technical Approach

## 1. Problem Statement & Design Principles

Standard visual benchmarks often suffer from three reliability failures:
1. **Model-generated ground truth** (circular evaluation where an LLM labels its own benchmark).
2. **Ambiguous visual edge cases** (e.g., asking "left or right?" when two objects differ by 4 pixels, or asking "blocked or clear?" when an obstacle barely grazes a robot's hull).
3. **Opaque error reporting** (reporting a single accuracy number without explaining *how* perception failed).

GOD-X VisionBench solves all three through a **code-first synthetic visual task factory** isolated cleanly inside the existing GOD-X platform.

---

## 2. System Architecture

```text
Seed (e.g. 20261206)
  │
  ▼
[1. Deterministic Scene Generator] (src/visionbench/sceneGenerator.ts)
  │  Mulberry32 PRNG + collision-free AABB placement + corridor balancing
  ├──► Structured Scene Metadata (objects, centers, bboxes, relationships, clearances)
  │         │
  │         ├──► [2. Pure TypeScript PNG Renderer] (src/visionbench/pngRenderer.ts)
  │         │        800×600 RGBA rasterizer + node:zlib DEFLATE + CRC32 PNG chunks
  │         │        (bit-for-bit deterministic PNGs, zero native deps)
  │         │
  │         └──► [3. 12-Category Question Generator & Independent Oracle]
  │                  (src/visionbench/questionOracle.ts)
  │                  Computes expected answers strictly from geometry;
  │                  rejects ambiguous candidates below geometric margins;
  │                  independently re-verifies every accepted task.
  │
  ▼
[4. Provider-Independent Evaluation Pipeline]
  (src/visionbench/visionAdapters.ts + src/visionbench/evaluator.ts)
  │  • GeminiVisionAdapter: sends ONLY PNG + question text (zero metadata leakage)
  │  • OfflinePipelineTestAdapter: clearly labeled simulated test harness
  │  • Multi-strategy scorer: exact, normalized, numeric words, spatial synonyms, distance tolerance (±0.75m), invalid detection
  │  • Automated error classifier: 8 structured failure classes
  │
  ▼
[5. Interactive Dashboard & Exporters]
  (src/views/VisionBenchView.tsx + src/server/visionBenchRoutes.ts + src/visionbench/exporter.ts)
  JSON · JSONL · CSV · PNG · Markdown Report · SVG Ground-Truth Overlay
```

---

## 3. Geometric Oracle & Ambiguity Filtering

Every task candidate is computed and independently re-verified by `recomputeOracleAnswer()` and `validateBenchmarkQuestion()` using strict geometric invariants:

| Reasoning Category | Geometric Calculation | Ambiguity Rejection Rule |
| --- | --- | --- |
| `object_counting` | Exact count of objects matching `type` | N/A (exact discrete count) |
| `object_identification` | `argmax(bbox.width * bbox.height)` across solid objects | Reject if `area1 / area2 < 1.12` (12% minimum area separation) |
| `left_right_relation` | `dx = subject.center.x - reference.center.x` | Reject if `|dx| < 45px` |
| `above_below_relation` | `dy = subject.center.y - reference.center.y` | Reject if `|dy| < 45px` |
| `nearest_object` | Minimum Euclidean distance `hypot(dx, dy)` from robot | Reject if `d2 - d1 < 24px` |
| `distance_comparison` | Compare `d(R1, A)` vs `d(R1, B)` | Reject if `|dA - dB| < 28px` |
| `distance_estimation` | Center-to-center Euclidean distance in meters (`px / 40px/m`, tolerance `±0.75m`) | Reject if objects overlap or invalid coordinates |
| `safe_zone_identification` | Bounding-box containment inside emerald safety zone `SZ*` | Reject if any object straddles zone boundary or zone has zero qualifying objects |
| `obstacle_identification` | Unique corridor blocker (`obstacle`/`barrier`) or nearest hazard | Reject if grazing or multiple blockers / margin `< 24px` |
| `path_blocked_or_clear` | Exact Liang-Barsky segment-to-AABB distance vs `robotRadiusPx` | Reject if clearance falls in `[r - 8px, r + 14px]` deadzone |
| `target_object_location` | Quadrant relative to `(width/2, height/2)` | Reject if within `< 35px` of horizontal or vertical center axis |
| `multi_step_spatial_reasoning` | Compositional 2-step (nearest box to `R1`, then left/right of `T1`) | Enforces BOTH Step 1 (`>=24px`) and Step 2 (`>=45px`) margins |

In the default 24-scene v2.0.0 dataset (`seed=20261206`), this automated filter generated **344 candidates**, verified **284 unambiguous tasks** (`11–12` per scene across `12/12` categories), and transparently logged **60 rejected borderline/invalid candidates** (`17.4%` ambiguity rejection rate, `0.9%` invalid question rate). The bundled `SAMPLE_RESULTS.json` records **24 live Gemini Vision (`gemini-4-hydrogen`) evaluations** spanning **3 scenes** (`vb-scene-001` [12], `vb-scene-002` [11], `vb-scene-003` [1]) out of the 284 oracle-verified tasks (`24/24` correct under scoring tolerance; `23/24` exact matches + 1 distance estimate within `±0.75m`); the full 284-task dataset has not yet undergone live model evaluation.

---

## 4. Zero-Leakage Model Evaluation & Provenance Honesty

- **No Metadata Leakage:** `GeminiVisionAdapter` constructs multimodal prompts containing **only** the base64-encoded PNG image (`image/png`) and the natural-language question + concise output format instruction. Scene JSON, coordinates, bounding boxes, and oracle answers are never serialized into any prompt.
- **Honest Provenance Distinction:** Every dataset, evaluation run, dashboard view, and Markdown export explicitly labels provenance across four states:
  - `DETERMINISTIC_CODE_GENERATED` (synthetic images & geometry)
  - `ORACLE_VERIFIED` (independent mathematical ground truth)
  - `REAL_AI` (`gemini-4-hydrogen` when `GEMINI_API_KEY` is configured)
  - `SIMULATED_OFFLINE_HARNESS` (`OfflinePipelineTestAdapter`, explicitly marked **NOT a real AI model**)

---

## 5. GOD-X Isolation & Security Preservation

VisionBench is strictly isolated inside:
- `src/visionbench/*`
- `src/server/visionBenchRoutes.ts` (mounted at `/api/visionbench` via 2 lines in `server.ts`)
- `src/views/VisionBenchView.tsx` (single navigation item in `src/App.tsx` and `src/shared/types.ts`)

VisionBench routes at `/api/visionbench` enforce verified Firebase user authentication and per-user rate limiting alongside GOD-X's Phase 1–3 security controls (Quantum Shield, Cloud KMS / durable security state, PostgreSQL TLS, CSP/CORS, Emergency Stop, and 22-entity Firestore security rules). Automated test coverage runs across the full GOD-X suite (`npm test`, `npm run test:rules`, and `npm run test:python`).
