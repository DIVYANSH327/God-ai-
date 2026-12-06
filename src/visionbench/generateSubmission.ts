import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_BASE_SEED,
  DEFAULT_DENSITY,
  DEFAULT_DIFFICULTY_MODE,
} from './sceneGenerator.ts';
import { renderWarehouseScenePng } from './pngRenderer.ts';
import { generateDatasetBundle } from './questionOracle.ts';
import {
  GeminiVisionAdapter,
  OfflinePipelineTestAdapter,
} from './visionAdapters.ts';
import { runBenchmarkEvaluation } from './evaluator.ts';
import {
  buildArchitectureDoc,
  buildDatasetCardDoc,
  buildMethodologyDoc,
  buildRunInstructionsDoc,
  buildSubmissionReadme,
  exportBenchmarkReportMarkdown,
  exportDatasetCsv,
  exportDatasetJson,
  exportDatasetJsonl,
  exportEvaluationResultsJson,
} from './exporter.ts';
import {
  ALL_QUESTION_CATEGORIES,
  type SceneDensity,
  type SceneDifficultyMode,
} from './types.ts';

function parseIntArg(args: string[], flag: string, fallback: number): number {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1]) {
    const parsed = Number.parseInt(args[idx + 1], 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function parseStringArg(args: string[], flag: string, fallback: string): string {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1]) {
    return args[idx + 1].trim();
  }
  return fallback;
}

async function main() {
  const args = process.argv.slice(2);
  const baseSeed = parseIntArg(args, '--seed', DEFAULT_BASE_SEED);
  const sceneCount = Math.max(1, Math.min(30, parseIntArg(args, '--scenes', 24)));
  const rawDifficulty = parseStringArg(args, '--difficulty', DEFAULT_DIFFICULTY_MODE).toLowerCase();
  const difficultyMode: SceneDifficultyMode =
    rawDifficulty === 'easy' ||
    rawDifficulty === 'medium' ||
    rawDifficulty === 'hard' ||
    rawDifficulty === 'mixed'
      ? rawDifficulty
      : DEFAULT_DIFFICULTY_MODE;
  const rawDensity = parseStringArg(args, '--density', DEFAULT_DENSITY).toLowerCase();
  const density: SceneDensity =
    rawDensity === 'sparse' || rawDensity === 'standard' || rawDensity === 'dense'
      ? rawDensity
      : DEFAULT_DENSITY;
  const useLiveGemini = args.includes('--live-gemini');
  const modelId = parseStringArg(args, '--model', 'gemini-4-hydrogen');

  const outDir = path.resolve(process.cwd(), 'visionbench-submission');
  const imgDir = path.join(outDir, 'images');
  await fs.mkdir(imgDir, { recursive: true });

  console.log(
    `[VisionBench Pro CLI] Generating ${sceneCount} deterministic warehouse scenes (seed=${baseSeed}, difficulty=${difficultyMode}, density=${density})...`
  );
  const dataset = generateDatasetBundle({
    baseSeed,
    sceneCount,
    difficultyMode,
    density,
  });

  // Remove stale scene PNGs when sceneCount shrinks
  const existingFiles = await fs.readdir(imgDir);
  const expectedFiles = new Set(dataset.scenes.map((s) => s.imageFilename));
  for (const file of existingFiles) {
    if (file.endsWith('.png') && !expectedFiles.has(file)) {
      await fs.unlink(path.join(imgDir, file));
    }
  }

  let totalPngBytes = 0;
  for (const scene of dataset.scenes) {
    const pngBuf = renderWarehouseScenePng(scene);
    totalPngBytes += pngBuf.length;
    await fs.writeFile(path.join(imgDir, scene.imageFilename), pngBuf);
  }

  const gemini = new GeminiVisionAdapter(undefined, modelId);
  if (useLiveGemini && !gemini.isAvailable()) {
    console.error(
      '[VisionBench Pro CLI] ERROR: --live-gemini was requested, but GEMINI_API_KEY is not configured in the environment. Refusing to fabricate live model results.'
    );
    process.exit(1);
  }

  const adapter = useLiveGemini ? gemini : new OfflinePipelineTestAdapter();

  console.log(
    `[VisionBench Pro CLI] Evaluating ${dataset.questions.length} verified tasks via ${adapter.name} (simulated=${adapter.isSimulated})...`
  );
  const evalRun = await runBenchmarkEvaluation({
    dataset,
    adapter,
    maxQuestions: adapter.isSimulated
      ? dataset.questions.length
      : Math.min(24, dataset.questions.length),
  });

  const jsonlContent = exportDatasetJsonl(dataset);
  const resultsJson = exportEvaluationResultsJson(evalRun);
  const validationReport = exportBenchmarkReportMarkdown(dataset, evalRun);

  // All 8 required Innodata Hackathon submission files
  await Promise.all([
    fs.writeFile(path.join(outDir, 'README.md'), buildSubmissionReadme(dataset, evalRun), 'utf8'),
    fs.writeFile(path.join(outDir, 'ARCHITECTURE.md'), buildArchitectureDoc(dataset), 'utf8'),
    fs.writeFile(path.join(outDir, 'METHODOLOGY.md'), buildMethodologyDoc(dataset), 'utf8'),
    fs.writeFile(path.join(outDir, 'VALIDATION_REPORT.md'), validationReport, 'utf8'),
    fs.writeFile(path.join(outDir, 'SAMPLE_TASKS.jsonl'), jsonlContent, 'utf8'),
    fs.writeFile(path.join(outDir, 'SAMPLE_RESULTS.json'), resultsJson, 'utf8'),
    fs.writeFile(path.join(outDir, 'DATASET_CARD.md'), buildDatasetCardDoc(dataset, evalRun), 'utf8'),
    fs.writeFile(path.join(outDir, 'RUN_INSTRUCTIONS.md'), buildRunInstructionsDoc(dataset), 'utf8'),
    // Keep legacy dataset filenames synchronized for compatibility
    fs.writeFile(path.join(outDir, 'SAMPLE_DATASET.json'), exportDatasetJson(dataset), 'utf8'),
    fs.writeFile(path.join(outDir, 'SAMPLE_DATASET.jsonl'), jsonlContent, 'utf8'),
    fs.writeFile(path.join(outDir, 'SAMPLE_DATASET.csv'), exportDatasetCsv(dataset, evalRun), 'utf8'),
  ]);

  console.log(`[VisionBench Pro CLI] Complete.`);
  console.log(`  Output dir: ${outDir}`);
  console.log(`  PNG images: ${dataset.sceneCount} files (${totalPngBytes.toLocaleString()} bytes total)`);
  console.log(
    `  Verified tasks: ${dataset.validationSummary.verifiedCount} (${dataset.validationSummary.rejectedCount} rejected, ${dataset.validationSummary.ambiguityRejectionRate}% rejection rate)`
  );
  console.log(
    `  Categories covered: ${dataset.validationSummary.categoriesCovered.length}/${ALL_QUESTION_CATEGORIES.length}`
  );
  console.log(
    `  Evaluation (${adapter.isSimulated ? 'SIMULATED OFFLINE HARNESS — NOT REAL AI' : adapter.modelId}): overall=${evalRun.overallAccuracy}%, spatial=${evalRun.spatialReasoningAccuracy}%, counting=${evalRun.objectCountingAccuracy}%, distance=${evalRun.distanceEstimationAccuracy}%, avgLatency=${evalRun.latencyStats.avgMs}ms`
  );
}

main().catch((err) => {
  console.error('[VisionBench Pro CLI] Error:', err);
  process.exit(1);
});
