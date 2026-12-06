import {
  ALL_QUESTION_CATEGORIES,
  QUESTION_CATEGORY_LABELS,
  type BenchmarkEvaluationRun,
  type GeneratedDatasetBundle,
  type RejectionCode,
} from './types.ts';

function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Full structured JSON export including dataset metadata, all scene geometry,
 * verified oracle tasks, and rejected ambiguous candidates.
 */
export function exportDatasetJson(dataset: GeneratedDatasetBundle): string {
  return JSON.stringify(dataset, null, 2);
}

/**
 * Structured JSON export for an evaluation run including reproducibility provenance,
 * aggregate competition metrics, latency stats, error taxonomy, and per-question records.
 */
export function exportEvaluationResultsJson(evalRun: BenchmarkEvaluationRun): string {
  return JSON.stringify(evalRun, null, 2);
}

/**
 * Standard JSONL export (one self-contained JSON task record per line)
 * suitable for HuggingFace / ML evaluation harnesses and hackathon SAMPLE_TASKS.jsonl.
 */
export function exportDatasetJsonl(dataset: GeneratedDatasetBundle): string {
  const sceneMap = new Map(dataset.scenes.map((s) => [s.sceneId, s]));
  return dataset.questions
    .map((q) => {
      const scene = sceneMap.get(q.sceneId);
      return JSON.stringify({
        questionId: q.questionId,
        imageId: q.imageId,
        imagePath: `images/${q.imageId}`,
        sceneId: q.sceneId,
        seed: scene?.seed ?? dataset.baseSeed,
        baseSeed: dataset.baseSeed,
        datasetVersion: dataset.datasetVersion,
        generatorVersion: dataset.generatorVersion,
        questionGenerationVersion: dataset.questionGenerationVersion,
        oracleVersion: dataset.oracleVersion,
        difficulty: q.difficulty,
        density: scene?.density ?? dataset.sceneConfig.density,
        category: q.category,
        questionText: q.questionText,
        expectedAnswer: q.expectedAnswer,
        answerType: q.answerType,
        allowedAnswers: q.allowedAnswers ?? null,
        oracleCalculation: q.oracleCalculation,
        verificationStatus: q.verificationStatus,
        ambiguityMarginPx: q.ambiguityMarginPx,
        referencedObjectIds: q.referencedObjectIds,
      });
    })
    .join('\n');
}

/**
 * Tabular CSV export of verified benchmark tasks, optionally enriched with
 * evaluation responses, match flags, latency, and error categories.
 */
export function exportDatasetCsv(
  dataset: GeneratedDatasetBundle,
  evalRun?: BenchmarkEvaluationRun | null
): string {
  const resultMap = new Map(evalRun?.results.map((r) => [r.questionId, r]) ?? []);
  const sceneMap = new Map(dataset.scenes.map((s) => [s.sceneId, s]));

  const headers = [
    'questionId',
    'imageId',
    'sceneId',
    'seed',
    'difficulty',
    'density',
    'category',
    'questionText',
    'expectedAnswer',
    'answerType',
    'verificationStatus',
    'oracleCalculation',
    ...(evalRun
      ? [
          'adapterId',
          'modelId',
          'isSimulated',
          'rawModelResponse',
          'normalizedModelAnswer',
          'exactMatch',
          'normalizedMatch',
          'numericErrorMeters',
          'isInvalidResponse',
          'isCorrect',
          'latencyMs',
          'errorCategory',
        ]
      : []),
  ];

  const rows = [headers.map(escapeCsvCell).join(',')];

  for (const q of dataset.questions) {
    const scene = sceneMap.get(q.sceneId);
    const res = resultMap.get(q.questionId);
    const baseCols: Array<string | number | boolean | null | undefined> = [
      q.questionId,
      q.imageId,
      q.sceneId,
      scene?.seed ?? dataset.baseSeed,
      q.difficulty,
      scene?.density ?? dataset.sceneConfig.density,
      q.category,
      q.questionText,
      q.expectedAnswer,
      q.answerType,
      q.verificationStatus,
      q.oracleCalculation,
    ];

    if (evalRun) {
      baseCols.push(
        evalRun.adapterId,
        evalRun.modelId,
        evalRun.isSimulated,
        res?.rawModelResponse ?? '',
        res?.normalizedModelAnswer ?? '',
        res?.exactMatch ?? '',
        res?.normalizedMatch ?? '',
        res?.numericErrorMeters ?? '',
        res?.isInvalidResponse ?? '',
        res?.isCorrect ?? '',
        res?.latencyMs ?? '',
        res?.errorCategory ?? ''
      );
    }

    rows.push(baseCols.map(escapeCsvCell).join(','));
  }

  return rows.join('\n');
}

const REJECTION_CODE_LABELS: Record<RejectionCode, string> = {
  ambiguous_geometry: 'Ambiguous Geometry (alignment / corridor / zone boundary)',
  multiple_answers: 'Multiple Valid Answers / Tie Margin',
  overlapping_objects: 'Overlapping / Straddling Objects',
  unsupported_scene: 'Question Unsupported by Scene Layout',
  insufficient_evidence: 'Insufficient Visual / Metadata Evidence',
  oracle_mismatch: 'Stored vs Recomputed Oracle Mismatch',
};

/**
 * Human-readable Markdown Benchmark & Validation Report with strict provenance disclosure.
 */
export function exportBenchmarkReportMarkdown(
  dataset: GeneratedDatasetBundle,
  evalRun?: BenchmarkEvaluationRun | null
): string {
  const vs = dataset.validationSummary;
  const totalCategories = ALL_QUESTION_CATEGORIES.length;

  const lines: string[] = [
    `# ${dataset.name} — Validation & Benchmark Report`,
    '',
    `**Tagline:** ${dataset.tagline}  `,
    `**Challenge Track:** Innodata Frontier AI Hackathon 2026 — Visual Task Factory (Warehouse Robotics)  `,
    `**Dataset ID:** \`${dataset.datasetId}\`  `,
    `**Versions:** Dataset \`${dataset.datasetVersion}\` · Generator \`${dataset.generatorVersion}\` · Question Gen \`${dataset.questionGenerationVersion}\` · Oracle \`${dataset.oracleVersion}\`  `,
    `**Base Seed:** \`${dataset.baseSeed}\` · **Difficulty Mode:** \`${dataset.sceneConfig.difficultyMode}\` · **Density:** \`${dataset.sceneConfig.density}\` · **Canvas:** \`${dataset.sceneConfig.width}x${dataset.sceneConfig.height}\` (\`${dataset.sceneConfig.pixelsPerMeter}px/m\`)  `,
    `**Reproduce Command:** \`${dataset.reproduceCommand}\`  `,
    `**Dataset Provenance:** \`${dataset.provenance}\``,
    '',
    '## 1. Synthetic Dataset & Independent Oracle Validation Summary',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Generated Warehouse Scenes (PNG) | ${dataset.sceneCount} |`,
    `| Total Candidate Tasks Generated | ${vs.totalGeneratedCandidates} |`,
    `| Oracle-Verified Valid Tasks | ${vs.verifiedCount} |`,
    `| Rejected Ambiguous / Invalid Candidates | ${vs.rejectedCount} |`,
    `| Ambiguity Rejection Rate | ${vs.ambiguityRejectionRate}% |`,
    `| Invalid Question Rate | ${vs.invalidQuestionRate}% |`,
    `| Task Categories Covered | ${vs.categoriesCovered.length} / ${totalCategories} |`,
    `| Verified Tasks per Scene (min–max) | ${vs.minTasksPerScene}–${vs.maxTasksPerScene} |`,
    '',
    '### Rejection Code Breakdown',
    '',
    '| Rejection Code | Meaning | Rejected Count |',
    '| --- | --- | --- |',
    ...(Object.keys(REJECTION_CODE_LABELS) as RejectionCode[]).map(
      (code) => `| \`${code}\` | ${REJECTION_CODE_LABELS[code]} | ${vs.rejectionBreakdown[code]} |`
    ),
    '',
  ];

  if (dataset.rejectedCandidates.length > 0) {
    lines.push('### Sample Rejected Candidates (Audit Trail)');
    lines.push('');
    lines.push('| Scene | Category | Rejection Code | Reason |');
    lines.push('| --- | --- | --- | --- |');
    for (const r of dataset.rejectedCandidates.slice(0, 15)) {
      lines.push(
        `| \`${r.sceneId}\` | \`${r.category}\` | \`${r.rejectionCode}\` | ${r.reason.replace(/\|/g, '/')} |`
      );
    }
    lines.push('');
  }

  if (evalRun) {
    lines.push('## 2. Evaluation Results');
    lines.push('');
    lines.push(`> **PROVENANCE DISCLOSURE:** ${evalRun.dataProvenanceBanner}`);
    lines.push('');
    lines.push('| Metric | Value |');
    lines.push('| --- | --- |');
    lines.push(`| Run ID | \`${evalRun.runId}\` |`);
    lines.push(`| Timestamp | \`${evalRun.createdAt}\` |`);
    lines.push(`| Adapter / Model | ${evalRun.adapterName} (\`${evalRun.modelId}\`) |`);
    lines.push(`| Provider Type | \`${evalRun.providerKind}\` (Simulated: \`${evalRun.isSimulated}\`) |`);
    lines.push(`| Live AI Evaluations Completed | ${evalRun.isSimulated ? 0 : evalRun.evaluatedResponses} |`);
    lines.push(`| Evaluated Responses | ${evalRun.evaluatedResponses} / ${evalRun.verifiedQuestions} |`);
    lines.push(`| Overall Accuracy | **${evalRun.overallAccuracy}%** (${evalRun.correctCount}/${evalRun.evaluatedResponses}) |`);
    lines.push(`| Spatial Reasoning Accuracy | ${evalRun.spatialReasoningAccuracy}% |`);
    lines.push(`| Object Counting Accuracy | ${evalRun.objectCountingAccuracy}% |`);
    lines.push(`| Distance Estimation Accuracy | ${evalRun.distanceEstimationAccuracy}% |`);
    lines.push(`| Exact Match Count | ${evalRun.exactMatchCount} |`);
    lines.push(`| Error Rate | ${evalRun.errorRate}% |`);
    lines.push(`| Invalid Response Rate | ${evalRun.invalidResponseRate}% (${evalRun.invalidResponseCount} responses) |`);
    lines.push(`| Ambiguity Rejection Rate | ${evalRun.ambiguityRejectionRate}% |`);
    lines.push(`| Invalid Question Rate | ${evalRun.invalidQuestionRate}% |`);
    lines.push(
      `| Latency (avg / min / p95 / max) | ${evalRun.latencyStats.avgMs}ms / ${evalRun.latencyStats.minMs}ms / ${evalRun.latencyStats.p95Ms}ms / ${evalRun.latencyStats.maxMs}ms |`
    );
    lines.push('');
    lines.push('### Category-Wise Accuracy');
    lines.push('');
    lines.push('| Category | Total | Correct | Errors | Accuracy |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const c of evalRun.categoryMetrics) {
      lines.push(`| ${c.label} | ${c.total} | ${c.correct} | ${c.errors} | ${c.accuracy}% |`);
    }
    lines.push('');
    lines.push('### Error Analysis Breakdown');
    lines.push('');
    lines.push('| Error Class | Count |');
    lines.push('| --- | --- |');
    for (const e of evalRun.errorBreakdown) {
      lines.push(`| ${e.label} | ${e.count} |`);
    }
    lines.push('');
    const sampleErrors = evalRun.results.filter((r) => !r.isCorrect).slice(0, 12);
    if (sampleErrors.length > 0) {
      lines.push('### Representative Failure Cases');
      lines.push('');
      lines.push('| Question ID | Image | Category | Ground Truth | Model Answer | Latency | Error Class |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- |');
      for (const err of sampleErrors) {
        lines.push(
          `| \`${err.questionId}\` | \`${err.imageId}\` | \`${err.category}\` | \`${err.expectedAnswer}\` | \`${err.rawModelResponse.replace(/\|/g, '/')}\` | ${err.latencyMs}ms | \`${err.errorCategory}\` |`
        );
      }
      lines.push('');
    }
  } else {
    lines.push('## 2. Evaluation Results');
    lines.push('');
    lines.push('No evaluation run attached to this report export.');
    lines.push('');
  }

  return lines.join('\n');
}

export function buildSubmissionReadme(
  dataset: GeneratedDatasetBundle,
  evalRun: BenchmarkEvaluationRun
): string {
  return `# GOD-X VisionBench Pro — Innodata Frontier AI Hackathon 2026

**Track:** Visual Task Factory — Synthetic Warehouse Robotics Visual Reasoning  
**Integrated Platform:** GOD-X AI Platform (\`src/visionbench/\`)  
**Dataset ID:** \`${dataset.datasetId}\` · **Version:** \`${dataset.version}\`

## Executive Summary

**GOD-X VisionBench Pro** is a deterministic, reusable visual benchmark factory built inside the existing GOD-X platform to test whether multimodal vision models genuinely understand warehouse robotics geometry, spatial layout, distances, safety zones, and blocked navigation corridors — rather than relying on text priors.

Every benchmark task is generated from a seeded structured warehouse scene representation, rendered to a crisp top-down PNG with a visible 1-meter floor grid and 2-meter header scale bar, and scored against an **independent geometric answer oracle** that never invokes any LLM or vision model to compute or verify reference answers.

## Verified Snapshot (Seed \`${dataset.baseSeed}\`)

| Artifact / Metric | Verified Value |
| --- | --- |
| Deterministic PNG Warehouse Scenes | ${dataset.sceneCount} (\`images/vb-scene-001.png\` … \`vb-scene-${String(dataset.sceneCount).padStart(3, '0')}.png\`) |
| Total Candidate Tasks Evaluated by Oracle | ${dataset.validationSummary.totalGeneratedCandidates} |
| Oracle-Verified Valid Tasks | ${dataset.validationSummary.verifiedCount} |
| Rejected Ambiguous / Invalid Candidates | ${dataset.validationSummary.rejectedCount} (${dataset.validationSummary.ambiguityRejectionRate}% rejection rate) |
| Reasoning Categories Covered | ${dataset.validationSummary.categoriesCovered.length} / ${ALL_QUESTION_CATEGORIES.length} |
| Evaluation Provenance | \`${evalRun.providerKind}\` (Simulated: \`${evalRun.isSimulated}\`, Live Gemini evaluations completed: ${evalRun.isSimulated ? 0 : evalRun.evaluatedResponses}) |

> **Honesty & Provenance Disclosure:** ${evalRun.dataProvenanceBanner}

## Submission Package Contents

| File | Description |
| --- | --- |
| \`README.md\` | Overview, verified metrics, and package directory |
| \`ARCHITECTURE.md\` | End-to-end system architecture and strict scene/oracle/model separation |
| \`METHODOLOGY.md\` | Deterministic scene synthesis, independent geometric oracle math, ambiguity thresholds, and scoring rules |
| \`VALIDATION_REPORT.md\` | Full validation audit trail, rejection breakdown, category accuracy, and error taxonomy |
| \`SAMPLE_TASKS.jsonl\` | Line-delimited verified warehouse benchmark tasks (${dataset.validationSummary.verifiedCount} tasks) |
| \`SAMPLE_RESULTS.json\` | Full structured evaluation run with reproducibility metadata and every per-question record |
| \`DATASET_CARD.md\` | Formal dataset card covering schema, object ontology, reasoning capabilities, and limitations |
| \`RUN_INSTRUCTIONS.md\` | Exact commands to reproduce datasets, run automated tests, and execute live Gemini Vision evaluation |
| \`images/*.png\` | ${dataset.sceneCount} deterministically rendered 800×600 warehouse robotics PNG scenes |
`;
}

export function buildArchitectureDoc(dataset: GeneratedDatasetBundle): string {
  return `# GOD-X VisionBench Pro — System Architecture

**Generator Version:** \`${dataset.generatorVersion}\` · **Oracle Version:** \`${dataset.oracleVersion}\` · **Dataset Version:** \`${dataset.datasetVersion}\`

## 1. End-to-End Visual Task Factory Pipeline

\`\`\`text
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
\`\`\`

## 2. Strict Anti-Leakage & Independence Boundaries

1. **Structured Metadata vs. Image Separation**: \`WarehouseSceneMetadata\` is stored strictly separately from the PNG byte buffer. Real vision adapters (\`GeminiVisionAdapter\`) receive **only** \`imagePngBuffer\` (base64 \`image/png\`) and \`question.questionText\`. Scene coordinates, bounding boxes, and \`expectedAnswer\` are never transmitted to any evaluated model.
2. **Independent Ground-Truth Oracle**: \`recomputeOracleAnswer\` and \`validateBenchmarkQuestion\` operate exclusively on deterministic scene coordinates and bounding boxes. Gemini (or any other LLM) is never used to generate, check, or patch ground-truth answers.
3. **GOD-X Integration Boundary**: VisionBench Pro extends the existing GOD-X Express route namespace (\`/api/visionbench/*\`) and UI view (\`src/views/VisionBenchView.tsx\`) while preserving GOD-X Live Camera Vision AI, Chat, Voice Core, Quantum Shield, Sentinel, and MY LLM without modification.

## 3. Core Source Modules

| Module | Path | Responsibility |
| --- | --- | --- |
| Domain & Provenance Types | \`src/visionbench/types.ts\` | Schemas for scenes, 12 question categories, rejection codes, latency stats, and reproducibility metadata |
| Scene Generator | \`src/visionbench/sceneGenerator.ts\` | Seeded Mulberry32 generator, AABB overlap guard, Liang-Barsky corridor solver, configurable difficulty & density |
| PNG Renderer | \`src/visionbench/pngRenderer.ts\` | Zero-dependency RGBA-to-PNG encoder with 1m floor grid, 2m scale bar, quadrant markers, and legend |
| Independent Oracle | \`src/visionbench/questionOracle.ts\` | Task generation across 12 categories, independent recomputation, and strict ambiguity/overlap rejection |
| Model Adapters | \`src/visionbench/visionAdapters.ts\` | Real server-side \`GeminiVisionAdapter\` (\`gemini-4-hydrogen\` / \`gemini-4-neon\`) and clearly labeled offline harness |
| Evaluator | \`src/visionbench/evaluator.ts\` | Response normalization, meter-tolerance scoring, domain metrics, latency percentiles, and error taxonomy |
| Exporters & CLI | \`src/visionbench/exporter.ts\`, \`src/visionbench/generateSubmission.ts\` | Machine-readable exports and automated submission package generation |
| API & UI | \`src/server/visionBenchRoutes.ts\`, \`src/views/VisionBenchView.tsx\` | Interactive scene explorer, configurable generation, evaluation runner, failure inspector, and 1-click export |
`;
}

export function buildMethodologyDoc(dataset: GeneratedDatasetBundle): string {
  return `# GOD-X VisionBench Pro — Benchmark Methodology

**Question Generation Version:** \`${dataset.questionGenerationVersion}\` · **Oracle Version:** \`${dataset.oracleVersion}\`

## 1. Warehouse Robotics Reasoning Capabilities

VisionBench Pro tests **12 structured question categories** covering all 10 warehouse robotics reasoning capabilities:

| # | Category ID | Competition Capability | Answer Type | Oracle Computation |
| --- | --- | --- | --- | --- |
| 1 | \`object_counting\` | Object counting | \`number\` | Exact count of objects matching \`type\` |
| 2 | \`object_identification\` | Robot, shelf & target identification | \`label\` | Argmax bounding-box area (ratio ≥ 1.12) or unique target ID |
| 3 | \`left_right_relation\` | Relative spatial relationships | \`relation\` | Sign of \`subject.center.x - reference.center.x\` (\`|dx| ≥ 45px\`) |
| 4 | \`above_below_relation\` | Relative spatial relationships | \`relation\` | Sign of \`subject.center.y - reference.center.y\` (\`|dy| ≥ 45px\`) |
| 5 | \`nearest_object\` | Multi-object spatial relationships | \`label\` | Argmin Euclidean distance from origin (margin ≥ 24px) |
| 6 | \`distance_comparison\` | Distance comparison & multi-object reasoning | \`label\` | Compare \`d(origin, A)\` vs \`d(origin, B)\` (\`|dA - dB| ≥ 28px\`) |
| 7 | \`distance_estimation\` | Metric distance estimation | \`distance_meters\` | \`hypot(dx, dy) / pixelsPerMeter\` (scored within \`±0.75m\`) |
| 8 | \`safe_zone_identification\` | Safe-zone identification | \`label\` / \`boolean_yes_no\` | Full AABB containment inside \`SZ*\` with ≥6px boundary margin |
| 9 | \`obstacle_identification\` | Obstacle detection | \`label\` | Unique corridor blocker via Liang-Barsky or nearest hazard |
| 10 | \`path_blocked_or_clear\` | Blocked-route reasoning | \`boolean_path\` | Minimum segment-to-AABB clearance vs \`robotRadiusPx\` |
| 11 | \`target_object_location\` | Target & shelf positioning | \`quadrant\` | Center vs canvas midpoints (axis margin ≥ 35px) |
| 12 | \`multi_step_spatial_reasoning\` | Warehouse navigation reasoning | \`relation\` | 2-step compositional chain (nearest object -> relative direction) |

## 2. Ambiguity & Invalid Task Rejection Rules

Every candidate task is audited by \`validateBenchmarkQuestion(scene, question)\`. A task is **rejected** and logged with a structured \`rejectionCode\` whenever any of the following occur:

- **\`insufficient_evidence\`**: Missing required fields, referenced object absent, or bounding box out-of-bounds / zero-area.
- **\`overlapping_objects\`**: Any two referenced solid objects overlap (\`boxesOverlap(a, b, 0)\`), objects are closer than 40px for distance estimation, or a solid object straddles a safety-zone boundary during occupant identification.
- **\`multiple_answers\`**: Tie or near-tie margins (nearest-object margin < 24px, distance comparison diff < 28px, largest-area ratio < 1.12, multiple corridor blockers, or multiple solid objects inside the same safety zone).
- **\`ambiguous_geometry\`**: Horizontal/vertical alignment separation < 45px, target within 35px of quadrant axes, corridor clearance inside the robot-radius deadzone (\`[r - 8px, r + 14px]\`), or object within 6px of a safety-zone perimeter.
- **\`unsupported_scene\`**: Scene lacks the object class or valid scale metadata required to answer the question.
- **\`oracle_mismatch\`**: Stored answer fails to match independent recomputation.

## 3. Scoring & Error Taxonomy

Responses from evaluated models are parsed by answer type (\`number\`, \`distance_meters\`, \`boolean_yes_no\`, \`relation\`, \`quadrant\`, \`boolean_path\`, \`label\`) and compared strictly against the oracle answer:

- **Distance Estimation Scoring**: Extracts decimal meters (e.g., \`8.4\`, \`8.4m\`, \`~8.5 meters\`) and marks correct when \`|predicted - expected| <= 0.75m\`.
- **Error Taxonomy (8 Failure Classes)**: \`wrong_count\`, \`missed_object\`, \`incorrect_spatial_relation\`, \`distance_estimation_error\`, \`missed_obstacle\`, \`hallucinated_object\`, \`invalid_response\`, and \`other_mismatch\`.
- **Honest Provenance**: Real Gemini Vision runs and offline deterministic test harness runs are strictly separated via \`providerKind\` and \`isSimulated\`. Missing \`GEMINI_API_KEY\` is reported transparently as unavailable and never masked as a live run.
`;
}

export function buildDatasetCardDoc(
  dataset: GeneratedDatasetBundle,
  evalRun: BenchmarkEvaluationRun
): string {
  const categoryCounts = ALL_QUESTION_CATEGORIES.map((cat) => {
    const count = dataset.questions.filter((q) => q.category === cat).length;
    return `| \`${cat}\` | ${QUESTION_CATEGORY_LABELS[cat]} | ${count} |`;
  }).join('\n');

  const difficultyCounts = (['easy', 'medium', 'hard'] as const).map((diff) => {
    const scenes = dataset.scenes.filter((s) => s.difficulty === diff).length;
    const tasks = dataset.questions.filter((q) => q.difficulty === diff).length;
    return `| \`${diff}\` | ${scenes} | ${tasks} |`;
  }).join('\n');

  return `# Dataset Card — GOD-X VisionBench Pro

## Dataset Summary

- **Dataset Name:** GOD-X VisionBench Pro (Warehouse Robotics Visual Task Factory)
- **Dataset ID:** \`${dataset.datasetId}\`
- **Dataset Version:** \`${dataset.datasetVersion}\`
- **Generator / Oracle Version:** \`${dataset.generatorVersion}\` / \`${dataset.oracleVersion}\`
- **Provenance:** \`${dataset.provenance}\`
- **License / Origin:** Original deterministic synthetic benchmark generated programmatically inside GOD-X (zero scraped web images, zero third-party copyrighted assets, zero PII).

## Configuration & Reproducibility

| Parameter | Value |
| --- | --- |
| \`baseSeed\` | \`${dataset.baseSeed}\` |
| \`sceneCount\` | \`${dataset.sceneCount}\` |
| \`difficultyMode\` | \`${dataset.sceneConfig.difficultyMode}\` |
| \`density\` | \`${dataset.sceneConfig.density}\` |
| \`imageResolution\` | \`${dataset.sceneConfig.width}x${dataset.sceneConfig.height}\` PNG (RGBA) |
| \`pixelsPerMeter\` | \`${dataset.sceneConfig.pixelsPerMeter}\` (1 grid square = 1.0m) |
| \`reproduceCommand\` | \`${dataset.reproduceCommand}\` |

## Object Ontology (7 Warehouse Classes)

1. \`mobile_robot\` (\`R*\`, cyan circular chassis with heading marker)
2. \`target_object\` (\`T*\`, magenta bullseye beacon)
3. \`box\` (\`B*\`, amber crate)
4. \`shelf\` (\`S*\`, steel-blue rectangular storage rack)
5. \`barrier\` (\`BR*\`, yellow-and-black striped hazard barrier)
6. \`obstacle\` (\`OB*\`, red-orange crossed hazard obstacle)
7. \`safety_zone\` (\`SZ*\`, translucent emerald hatched floor zone)

## Split by Difficulty

| Difficulty | Scenes | Verified Tasks |
| --- | --- | --- |
${difficultyCounts}

## Task Distribution Across Categories (${dataset.validationSummary.verifiedCount} Verified Tasks)

| Category ID | Display Label | Verified Tasks |
| --- | --- | --- |
${categoryCounts}

## Quality Assurance & Known Limitations

- **Verified Tasks:** ${dataset.validationSummary.verifiedCount} / ${dataset.validationSummary.totalGeneratedCandidates} candidates (${dataset.validationSummary.rejectedCount} rejected, ambiguity rejection rate ${dataset.validationSummary.ambiguityRejectionRate}%).
- **2D Top-Down Synthetic Domain:** Scenes represent clean orthographic top-down warehouse floor plans designed to isolate pure visual-spatial reasoning without photographic noise; they complement rather than replace real-camera perception (which GOD-X provides separately in Live Camera Vision AI).
- **Sample Evaluation Provenance:** \`SAMPLE_RESULTS.json\` included in this package was generated with \`${evalRun.providerKind}\` (\`isSimulated=${evalRun.isSimulated}\`). Live Gemini Vision evaluation requires configuring \`GEMINI_API_KEY\`.
`;
}

export function buildRunInstructionsDoc(dataset: GeneratedDatasetBundle): string {
  return `# Run Instructions — GOD-X VisionBench Pro

## Prerequisites

- Node.js 22+ and npm installed
- Dependencies installed via \`npm install\`
- Optional (for live Gemini Vision evaluation): \`GEMINI_API_KEY\` configured in environment or \`.env\`

## 1. Run Complete Automated Test Suite

Run all VisionBench Pro unit, oracle, ambiguity-rejection, scoring, and reproducibility tests:

\`\`\`bash
npx --yes tsx --test src/visionbench/visionBench.test.ts src/visionbench/liveCamera.test.ts
\`\`\`

Run the full GOD-X TypeScript & type-check suite:

\`\`\`bash
npx tsc --noEmit
npx --yes tsx --test $(find src -name '*.test.ts' | sort)
\`\`\`

## 2. Reproduce the Synthetic Dataset & Submission Package (Offline Deterministic Harness)

Reproduces identical PNG scenes, \`SAMPLE_TASKS.jsonl\`, \`SAMPLE_RESULTS.json\`, and all submission documentation bit-for-bit:

\`\`\`bash
${dataset.reproduceCommand}
\`\`\`

Custom seed, difficulty, and density examples:

\`\`\`bash
# Hard-only dense warehouse stress test (12 scenes, custom seed)
npx --yes tsx src/visionbench/generateSubmission.ts --seed 991234 --scenes 12 --difficulty hard --density dense

# Easy sparse layout baseline
npx --yes tsx src/visionbench/generateSubmission.ts --seed 424242 --scenes 10 --difficulty easy --density sparse
\`\`\`

## 3. Run Live Gemini Vision Model Evaluation

Requires \`GEMINI_API_KEY\` to be set in your environment (never hardcode API keys in source files):

\`\`\`bash
export GEMINI_API_KEY="your-api-key-here"
npx --yes tsx src/visionbench/generateSubmission.ts --seed ${dataset.baseSeed} --scenes ${dataset.sceneCount} --live-gemini --model gemini-4-hydrogen
\`\`\`

> If \`GEMINI_API_KEY\` is not set, \`--live-gemini\` refuses to fabricate live scores and exits with a clear unavailability error.

## 4. Launch Interactive GOD-X VisionBench Dashboard

\`\`\`bash
npm run dev
\`\`\`

Open \`http://localhost:3000\`, navigate to **VisionBench** (via **Tools → VisionBench**), select the **Scene Factory & Oracle** or **Model Evaluation** tab to configure seeds, difficulty modes, and densities, inspect oracle calculations and rejected candidates, run evaluations, and export artifacts.
`;
}
