# GOD-X VisionBench Pro — System Architecture

**Generator Version:** `2.0.0` · **Oracle Version:** `2.0.0` · **Dataset Version:** `2.0.0`

## 1. End-to-End Visual Task Factory Pipeline

```text
Configurable Seed & Scene Parameters (baseSeed, sceneCount, difficultyMode, density, pixelsPerMeter)
        │
        ▼
[1] Deterministic Scene Generator (src/visionbench/sceneGenerator.ts)
    - Mulberry32 PRNG (cross-platform identical output)
    - Non-overlapping AABB placement for 7 object classes
    - Exact Liang-Barsky corridor clearance & safety-zone containment metadata
        │
        ├───────────────────────────────────────────────────────────┐
        ▼                                                           ▼
[2] Deterministic PNG Renderer                              [3] Question Generator &
    (src/visionbench/pngRenderer.ts)                            Independent Answer Oracle
    - Pure TypeScript + node:zlib PNG encoder                   (src/visionbench/questionOracle.ts)
    - 1m (40px) floor grid + 2M scale bar                       - 12 reasoning categories
    - Crisp 5x7 bitmap labels & color legend                    - Strict geometric recomputation
        │                                                       - Rejects ambiguous/overlapping tasks
        │  PNG bytes ONLY (zero scene metadata!)                    │
        ▼                                                           ▼
[4] Vision Model Adapter                                    Verified Ground Truth +
    (src/visionbench/visionAdapters.ts)                     Rejection Audit Trail
    - GeminiVisionAdapter (@google/genai, server-side)              │
    - OfflinePipelineTestAdapter (clearly labeled simulated)        │
        │                                                           │
        └──────────────────────────┬────────────────────────────────┘
                                   ▼
[5] Independent Scoring & Error Taxonomy Engine (src/visionbench/evaluator.ts)
    - Exact, normalized, numeric, meter-tolerance (±0.75m), yes/no, spatial & label matching
    - Overall, Spatial, Counting, Distance accuracy + Latency stats + 8 error classes
                                   │
                                   ▼
[6] Reproducible Exporters & GOD-X Dashboard (exporter.ts, visionBenchRoutes.ts, VisionBenchView.tsx)
    - JSON, JSONL (SAMPLE_TASKS.jsonl), CSV, Markdown Report, SAMPLE_RESULTS.json, PNGs
```

## 2. Strict Anti-Leakage & Independence Boundaries

1. **Structured Metadata vs. Image Separation**: `WarehouseSceneMetadata` is stored strictly separately from the PNG byte buffer. Real vision adapters (`GeminiVisionAdapter`) receive **only** `imagePngBuffer` (base64 `image/png`) and `question.questionText`. Scene coordinates, bounding boxes, and `expectedAnswer` are never transmitted to any evaluated model.
2. **Independent Ground-Truth Oracle**: `recomputeOracleAnswer` and `validateBenchmarkQuestion` operate exclusively on deterministic scene coordinates and bounding boxes. Gemini (or any other LLM) is never used to generate, check, or patch ground-truth answers.
3. **GOD-X Integration Boundary**: VisionBench Pro extends the existing GOD-X Express route namespace (`/api/visionbench/*`) and UI view (`src/views/VisionBenchView.tsx`) while preserving GOD-X Live Camera Vision AI, Chat, Voice Core, Quantum Shield, Sentinel, and MY LLM without modification.

## 3. Core Source Modules

| Module | Path | Responsibility |
| --- | --- | --- |
| Domain & Provenance Types | `src/visionbench/types.ts` | Schemas for scenes, 12 question categories, rejection codes, latency stats, and reproducibility metadata |
| Scene Generator | `src/visionbench/sceneGenerator.ts` | Seeded Mulberry32 generator, AABB overlap guard, Liang-Barsky corridor solver, configurable difficulty & density |
| PNG Renderer | `src/visionbench/pngRenderer.ts` | Zero-dependency RGBA-to-PNG encoder with 1m floor grid, 2m scale bar, quadrant markers, and legend |
| Independent Oracle | `src/visionbench/questionOracle.ts` | Task generation across 12 categories, independent recomputation, and strict ambiguity/overlap rejection |
| Model Adapters | `src/visionbench/visionAdapters.ts` | Real server-side `GeminiVisionAdapter` (`gemini-4-hydrogen` / `gemini-4-neon`) and clearly labeled offline harness |
| Evaluator | `src/visionbench/evaluator.ts` | Response normalization, meter-tolerance scoring, domain metrics, latency percentiles, and error taxonomy |
| Exporters & CLI | `src/visionbench/exporter.ts`, `src/visionbench/generateSubmission.ts` | Machine-readable exports and automated submission package generation |
| API & UI | `src/server/visionBenchRoutes.ts`, `src/views/VisionBenchView.tsx` | Interactive scene explorer, configurable generation, evaluation runner, failure inspector, and 1-click export |
