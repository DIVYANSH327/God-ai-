import express, { type Request, type RequestHandler, type Response } from 'express';
import {
  DEFAULT_BASE_SEED,
  DEFAULT_DENSITY,
  DEFAULT_DIFFICULTY_MODE,
  generateWarehouseScene,
} from '../visionbench/sceneGenerator.ts';
import { renderWarehouseScenePng } from '../visionbench/pngRenderer.ts';
import { generateDatasetBundle } from '../visionbench/questionOracle.ts';
import {
  createVisionAdapterById,
  listAvailableVisionAdapters,
} from '../visionbench/visionAdapters.ts';
import { runBenchmarkEvaluation } from '../visionbench/evaluator.ts';
import {
  exportBenchmarkReportMarkdown,
  exportDatasetCsv,
  exportDatasetJson,
  exportDatasetJsonl,
  exportEvaluationResultsJson,
} from '../visionbench/exporter.ts';
import {
  ALL_QUESTION_CATEGORIES,
  VISIONBENCH_VERSION,
  type BenchmarkEvaluationRun,
  type GeneratedDatasetBundle,
  type SceneDensity,
  type SceneDifficulty,
  type SceneDifficultyMode,
} from '../visionbench/types.ts';
import {
  ALLOWED_CAMERA_MIME_TYPES,
  CONTINUOUS_INTERVAL_OPTIONS_SEC,
  MAX_CAMERA_IMAGE_BYTES,
  MAX_CONTINUOUS_FRAMES_PER_SESSION,
  validateCameraAnalyzePayload,
} from '../visionbench/liveCameraLogic.ts';
import {
  analyzeLiveCameraImage,
  formatLiveVisionUpstreamError,
  isLiveGeminiVisionConfigured,
  resolveConfiguredVisionModel,
  type LiveVisionClientLike,
} from '../visionbench/liveCameraAnalyzer.ts';
import {
  createOperationRateLimiter,
  type OperationRateLimitConsumer,
} from './authMiddleware.ts';
import { getQuantumShield } from './quantumShieldCrypto.ts';
import {
  createEmergencyStopGuard,
  defaultEmergencyStopStore,
  type EmergencyStopPolicyStore,
} from '../db/securityPolicyRepository.ts';

const ALLOWED_DIFFICULTIES: readonly SceneDifficulty[] = ['easy', 'medium', 'hard'];
const ALLOWED_DIFFICULTY_MODES: readonly SceneDifficultyMode[] = ['mixed', 'easy', 'medium', 'hard'];
const ALLOWED_DENSITIES: readonly SceneDensity[] = ['sparse', 'standard', 'dense'];

function parseBoundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parseSeed(raw: unknown, fallback = DEFAULT_BASE_SEED): number {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return (Math.floor(Math.abs(n)) >>> 0) || fallback;
}

function parseDifficultyMode(raw: unknown): SceneDifficultyMode {
  const s = String(raw ?? '').toLowerCase();
  return ALLOWED_DIFFICULTY_MODES.includes(s as SceneDifficultyMode)
    ? (s as SceneDifficultyMode)
    : DEFAULT_DIFFICULTY_MODE;
}

function parseDensity(raw: unknown): SceneDensity {
  const s = String(raw ?? '').toLowerCase();
  return ALLOWED_DENSITIES.includes(s as SceneDensity) ? (s as SceneDensity) : DEFAULT_DENSITY;
}

export interface VisionBenchDemoStep {
  stepNumber: number;
  title: string;
  provenanceTag: 'GENERATED' | 'VERIFIED' | 'EVALUATED_REAL_AI' | 'SIMULATED_OFFLINE' | 'EXPORTED';
  detail: string;
}

export interface VisionBenchRouterOptions {
  requireVerifiedUser: RequestHandler;
  visionClient?: LiveVisionClientLike;
  consumeRateLimit?: OperationRateLimitConsumer;
  emergencyStopStore?: EmergencyStopPolicyStore;
}

const defaultVisionBenchRateLimitConsumer: OperationRateLimitConsumer = (params) =>
  getQuantumShield().getStateStore().rateLimits.consume(params);

export function createVisionBenchRouter(options: VisionBenchRouterOptions) {
  const router = express.Router();
  const standardJson = express.json({ limit: '512kb' });
  const liveCameraJson = express.json({ limit: '6mb' });
  const consumeRateLimit = options.consumeRateLimit ?? defaultVisionBenchRateLimitConsumer;
  const enforceEmergencyStop = createEmergencyStopGuard({
    store: options.emergencyStopStore ?? defaultEmergencyStopStore,
    actionLabel: 'VisionBench AI analysis',
  });

  const liveCameraRateLimit = createOperationRateLimiter({
    operation: 'visionbench_live_camera',
    maxRequests: 12,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });
  const computeRateLimit = createOperationRateLimiter({
    operation: 'visionbench_compute',
    maxRequests: 15,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });
  const sceneImageRateLimit = createOperationRateLimiter({
    operation: 'visionbench_scene_image',
    maxRequests: 60,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });
  const evaluateRateLimit = createOperationRateLimiter({
    operation: 'visionbench_evaluate',
    maxRequests: 6,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });

  // Live Camera Vision AI — Read-only status (no secrets, no private data)
  router.get('/live-camera/status', options.requireVerifiedUser, (_req: Request, res: Response) => {
    const configuredModel = resolveConfiguredVisionModel();
    const geminiConfigured = isLiveGeminiVisionConfigured();
    res.json({
      geminiConfigured,
      configuredModel,
      authRequired: true,
      allowedMimeTypes: ALLOWED_CAMERA_MIME_TYPES,
      maxImageBytes: MAX_CAMERA_IMAGE_BYTES,
      continuousIntervalOptionsSec: CONTINUOUS_INTERVAL_OPTIONS_SEC,
      maxContinuousFramesPerSession: MAX_CONTINUOUS_FRAMES_PER_SESSION,
      storesImagesOnServer: false,
    });
  });

  // Live Camera Vision AI — Authenticated real Gemini multimodal analysis
  router.post(
    '/live-camera/analyze',
    options.requireVerifiedUser,
    enforceEmergencyStop,
    liveCameraRateLimit,
    liveCameraJson,
    async (req: Request, res: Response) => {
      const validation = validateCameraAnalyzePayload(req.body);
      if (!validation.ok) {
        res.status(validation.statusCode).json({ error: validation.error });
        return;
      }

      const configuredModel = resolveConfiguredVisionModel();
      if (!options.visionClient && !isLiveGeminiVisionConfigured()) {
        res.status(503).json({
          error:
            'GEMINI_API_KEY is not configured on the backend. Add a Gemini API key in Settings > Secrets to analyze live camera images.',
        });
        return;
      }

      try {
        const analysis = await analyzeLiveCameraImage(validation.value, {
          visionClient: options.visionClient,
          modelName: configuredModel,
        });
        res.json({ analysis });
      } catch (err) {
        const formatted = formatLiveVisionUpstreamError(err, configuredModel);
        res.status(formatted.statusCode).json({ error: formatted.message });
      }
    }
  );

  // Apply standard 512kb JSON limit to synthetic Visual Task Factory routes
  router.use(standardJson);

  // Lightweight deterministic caches for fast interactive browsing (bounded)
  const datasetCache = new Map<string, GeneratedDatasetBundle>();
  const evaluationHistory: BenchmarkEvaluationRun[] = [];

  const getOrCreateDataset = (
    baseSeed: number,
    sceneCount: number,
    difficultyMode: SceneDifficultyMode = DEFAULT_DIFFICULTY_MODE,
    density: SceneDensity = DEFAULT_DENSITY
  ): GeneratedDatasetBundle => {
    const key = `${baseSeed}:${sceneCount}:${difficultyMode}:${density}`;
    const existing = datasetCache.get(key);
    if (existing) return existing;
    const bundle = generateDatasetBundle({ baseSeed, sceneCount, difficultyMode, density });
    if (datasetCache.size >= 12) {
      const oldestKey = datasetCache.keys().next().value;
      if (oldestKey) datasetCache.delete(oldestKey);
    }
    datasetCache.set(key, bundle);
    return bundle;
  };

  // 1. Status, available adapters & recent experiment history
  router.get('/status', options.requireVerifiedUser, (_req: Request, res: Response) => {
    const defaultDataset = getOrCreateDataset(DEFAULT_BASE_SEED, 24);
    res.json({
      name: 'GOD-X VisionBench Pro',
      tagline: 'Can AI Really See?',
      track: 'Visual Task Factory — Synthetic Warehouse Robotics',
      version: VISIONBENCH_VERSION,
      defaultBaseSeed: DEFAULT_BASE_SEED,
      defaultSceneCount: 24,
      defaultDifficultyMode: DEFAULT_DIFFICULTY_MODE,
      defaultDensity: DEFAULT_DENSITY,
      totalCategories: ALL_QUESTION_CATEGORIES.length,
      adapters: listAvailableVisionAdapters(),
      defaultDatasetSummary: {
        datasetId: defaultDataset.datasetId,
        sceneCount: defaultDataset.sceneCount,
        verifiedQuestions: defaultDataset.validationSummary.verifiedCount,
        rejectedCandidates: defaultDataset.validationSummary.rejectedCount,
        ambiguityRejectionRate: defaultDataset.validationSummary.ambiguityRejectionRate,
        categoriesCovered: defaultDataset.validationSummary.categoriesCovered.length,
        reproduceCommand: defaultDataset.reproduceCommand,
      },
      experimentHistory: evaluationHistory.map((run) => ({
        runId: run.runId,
        createdAt: run.createdAt,
        baseSeed: run.baseSeed,
        sceneCount: run.sceneCount,
        adapterId: run.adapterId,
        adapterName: run.adapterName,
        modelId: run.modelId,
        providerKind: run.providerKind,
        isSimulated: run.isSimulated,
        evaluatedResponses: run.evaluatedResponses,
        correctCount: run.correctCount,
        overallAccuracy: run.overallAccuracy,
        spatialReasoningAccuracy: run.spatialReasoningAccuracy,
        objectCountingAccuracy: run.objectCountingAccuracy,
        distanceEstimationAccuracy: run.distanceEstimationAccuracy,
        ambiguityRejectionRate: run.ambiguityRejectionRate,
        avgLatencyMs: run.latencyStats.avgMs,
        errorRate: run.errorRate,
        invalidResponseCount: run.invalidResponseCount,
      })),
    });
  });

  // 2. Deterministic Dataset + Oracle Verification Generator (Authenticated + Rate Limited)
  router.post(
    '/generate',
    options.requireVerifiedUser,
    computeRateLimit,
    (req: Request, res: Response) => {
      const baseSeed = parseSeed(req.body?.baseSeed, DEFAULT_BASE_SEED);
      const sceneCount = parseBoundedInt(req.body?.sceneCount, 24, 1, 30);
      const difficultyMode = parseDifficultyMode(req.body?.difficultyMode);
      const density = parseDensity(req.body?.density);
      const dataset = getOrCreateDataset(baseSeed, sceneCount, difficultyMode, density);
      res.json({ dataset });
    }
  );

  // 3. Deterministic PNG Scene Renderer (Authenticated + Rate Limited)
  router.get(
    '/scenes/:sceneId/image.png',
    options.requireVerifiedUser,
    sceneImageRateLimit,
    (req: Request, res: Response) => {
      const sceneIndex = parseBoundedInt(req.query.sceneIndex, 1, 1, 100);
      const seed = parseSeed(req.query.seed, (DEFAULT_BASE_SEED + sceneIndex * 7919) >>> 0);
      const rawDiff = String(req.query.difficulty ?? '');
      const difficulty: SceneDifficulty = ALLOWED_DIFFICULTIES.includes(rawDiff as SceneDifficulty)
        ? (rawDiff as SceneDifficulty)
        : sceneIndex % 3 === 1
          ? 'easy'
          : sceneIndex % 3 === 2
            ? 'medium'
            : 'hard';
      const density = parseDensity(req.query.density);

      const scene = generateWarehouseScene({
        seed,
        sceneIndex,
        difficulty,
        density,
      });
      const pngBuffer = renderWarehouseScenePng(scene);
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Content-Disposition', `inline; filename="${scene.imageFilename}"`);
      res.send(pngBuffer);
    }
  );

  // 4. Run Vision Model Evaluation (Authenticated + Emergency Stop + Rate Limited)
  router.post(
    '/evaluate',
    options.requireVerifiedUser,
    enforceEmergencyStop,
    evaluateRateLimit,
    async (req: Request, res: Response) => {
    try {
      const baseSeed = parseSeed(req.body?.baseSeed, DEFAULT_BASE_SEED);
      const sceneCount = parseBoundedInt(req.body?.sceneCount, 24, 1, 30);
      const difficultyMode = parseDifficultyMode(req.body?.difficultyMode);
      const density = parseDensity(req.body?.density);
      const adapterId =
        typeof req.body?.adapterId === 'string' && req.body.adapterId.trim()
          ? req.body.adapterId.trim()
          : 'offline-test-harness';

      const adapter = createVisionAdapterById(adapterId);
      if (!adapter.isAvailable()) {
        res.status(503).json({
          status: 'unavailable',
          modelId: adapter.modelId,
          liveEvaluationsCompleted: 0,
          error: `${adapter.name} is unavailable because GEMINI_API_KEY is not configured in this environment. Set GEMINI_API_KEY in Settings > Secrets, or run the clearly labeled Offline Pipeline Test Harness.`,
        });
        return;
      }

      const dataset = getOrCreateDataset(baseSeed, sceneCount, difficultyMode, density);
      const defaultLimit = adapter.isSimulated
        ? dataset.questions.length
        : Math.min(12, dataset.questions.length);
      const maxQuestions = parseBoundedInt(
        req.body?.maxQuestions,
        defaultLimit,
        1,
        adapter.isSimulated ? dataset.questions.length : 24
      );

      const evaluation = await runBenchmarkEvaluation({
        dataset,
        adapter,
        maxQuestions,
      });

      evaluationHistory.unshift(evaluation);
      if (evaluationHistory.length > 15) {
        evaluationHistory.length = 15;
      }

      res.json({
        dataset,
        evaluation,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 5. Complete 9-Step Hackathon Demo Flow (Authenticated + Emergency Stop + Rate Limited)
  router.post(
    '/demo',
    options.requireVerifiedUser,
    enforceEmergencyStop,
    evaluateRateLimit,
    async (req: Request, res: Response) => {
    try {
      const baseSeed = parseSeed(req.body?.baseSeed, DEFAULT_BASE_SEED);
      const sceneCount = parseBoundedInt(req.body?.sceneCount, 24, 1, 30);
      const difficultyMode = parseDifficultyMode(req.body?.difficultyMode);
      const density = parseDensity(req.body?.density);
      const requestedAdapterId =
        typeof req.body?.adapterId === 'string' && req.body.adapterId.trim()
          ? req.body.adapterId.trim()
          : 'offline-test-harness';

      const dataset = getOrCreateDataset(baseSeed, sceneCount, difficultyMode, density);
      const requestedIsGemini =
        requestedAdapterId === 'gemini-4-hydrogen' || requestedAdapterId === 'gemini-4-neon';
      const adapter = createVisionAdapterById(
        requestedIsGemini && createVisionAdapterById(requestedAdapterId).isAvailable()
          ? requestedAdapterId
          : 'offline-test-harness'
      );

      const maxQuestions = adapter.isSimulated
        ? dataset.questions.length
        : Math.min(12, dataset.questions.length);
      const evaluation = await runBenchmarkEvaluation({
        dataset,
        adapter,
        maxQuestions,
      });

      evaluationHistory.unshift(evaluation);
      if (evaluationHistory.length > 15) {
        evaluationHistory.length = 15;
      }

      const featuredScene = dataset.scenes[0];
      const featuredPngBytes = renderWarehouseScenePng(featuredScene).length;
      const featuredErrors = evaluation.results.filter((r) => !r.isCorrect).slice(0, 6);
      const evalTag = adapter.isSimulated ? 'SIMULATED_OFFLINE' : 'EVALUATED_REAL_AI';

      const steps: VisionBenchDemoStep[] = [
        {
          stepNumber: 1,
          title: 'Generate synthetic warehouse scenes',
          provenanceTag: 'GENERATED',
          detail: `Deterministically generated ${dataset.sceneCount} warehouse robotics PNG scenes from seed ${dataset.baseSeed} (mode: ${difficultyMode}, density: ${density}).`,
        },
        {
          stepNumber: 2,
          title: 'Display generated image & structured metadata',
          provenanceTag: 'GENERATED',
          detail: `Rendered ${featuredScene.imageFilename} (${featuredScene.width}×${featuredScene.height} PNG, ${featuredPngBytes.toLocaleString()} bytes) with ${featuredScene.objects.length} labeled objects and 1m grid scale bar.`,
        },
        {
          stepNumber: 3,
          title: 'Generate 12-category visual reasoning questions',
          provenanceTag: 'GENERATED',
          detail: `Created ${dataset.validationSummary.totalGeneratedCandidates} candidate tasks spanning ${dataset.validationSummary.categoriesCovered.length}/${ALL_QUESTION_CATEGORIES.length} reasoning categories including metric distance estimation and safe-zone identification.`,
        },
        {
          stepNumber: 4,
          title: 'Compute independent oracle ground-truth answers',
          provenanceTag: 'VERIFIED',
          detail: `Independent geometric oracle verified ${dataset.validationSummary.verifiedCount} answers from scene metadata and rejected ${dataset.validationSummary.rejectedCount} ambiguous candidates (${dataset.validationSummary.ambiguityRejectionRate}% rejection rate).`,
        },
        {
          stepNumber: 5,
          title: adapter.isSimulated
            ? 'Run Offline Pipeline Test Harness (Simulated — NOT Real AI)'
            : `Evaluate live vision model (${adapter.modelId})`,
          provenanceTag: evalTag,
          detail: adapter.isSimulated
            ? `Evaluated ${evaluation.evaluatedResponses} verified tasks through the deterministic offline test harness (GEMINI_API_KEY not configured — clearly labeled simulated).`
            : `Evaluated ${evaluation.evaluatedResponses} verified tasks live via ${adapter.modelId} using PNG images and questions only.`,
        },
        {
          stepNumber: 6,
          title: 'Score model responses against independent oracle',
          provenanceTag: evalTag,
          detail: `Overall ${evaluation.overallAccuracy}% · Spatial ${evaluation.spatialReasoningAccuracy}% · Counting ${evaluation.objectCountingAccuracy}% · Distance Est. ${evaluation.distanceEstimationAccuracy}% · Avg Latency ${evaluation.latencyStats.avgMs}ms.`,
        },
        {
          stepNumber: 7,
          title: 'Display category-wise benchmark metrics',
          provenanceTag: evalTag,
          detail: `Computed accuracy breakdown across ${evaluation.categoryMetrics.length} spatial, metric, counting, safe-zone, and navigation reasoning categories.`,
        },
        {
          stepNumber: 8,
          title: 'Inspect concrete failure cases in Error Analysis',
          provenanceTag: evalTag,
          detail: `Classified ${evaluation.evaluatedResponses - evaluation.correctCount} errors across 8 failure categories including distance estimation drift, wrong counts, missed obstacles, hallucinations, and invalid responses.`,
        },
        {
          stepNumber: 9,
          title: 'Export reproducible benchmark dataset & submission bundle',
          provenanceTag: 'EXPORTED',
          detail: `Ready for 1-click JSON, SAMPLE_TASKS.jsonl, SAMPLE_RESULTS.json, CSV, and Markdown Report export. Reproducible via: ${dataset.reproduceCommand}`,
        },
      ];

      res.json({
        steps,
        dataset,
        evaluation,
        featuredErrors,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 6. Export Dataset & Evaluation Reports (Authenticated + Rate Limited)
  router.post(
    '/export',
    options.requireVerifiedUser,
    computeRateLimit,
    (req: Request, res: Response) => {
    const baseSeed = parseSeed(req.body?.baseSeed, DEFAULT_BASE_SEED);
    const sceneCount = parseBoundedInt(req.body?.sceneCount, 24, 1, 30);
    const difficultyMode = parseDifficultyMode(req.body?.difficultyMode);
    const density = parseDensity(req.body?.density);
    const format = String(req.body?.format ?? 'json').toLowerCase();
    const runId = typeof req.body?.runId === 'string' ? req.body.runId : '';

    const dataset = getOrCreateDataset(baseSeed, sceneCount, difficultyMode, density);
    const matchedRun =
      evaluationHistory.find((r) => r.runId === runId) ??
      evaluationHistory.find((r) => r.baseSeed === baseSeed && r.sceneCount === sceneCount) ??
      null;

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${dataset.datasetId}.json"`);
      res.send(exportDatasetJson(dataset));
      return;
    }
    if (format === 'jsonl') {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="SAMPLE_TASKS.jsonl"`);
      res.send(exportDatasetJsonl(dataset));
      return;
    }
    if (format === 'results_json') {
      if (!matchedRun) {
        res.status(400).json({ error: 'Run an evaluation first before exporting SAMPLE_RESULTS.json.' });
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="SAMPLE_RESULTS.json"`);
      res.send(exportEvaluationResultsJson(matchedRun));
      return;
    }
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${dataset.datasetId}.csv"`);
      res.send(exportDatasetCsv(dataset, matchedRun));
      return;
    }
    if (format === 'report_md' || format === 'md' || format === 'markdown') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="VALIDATION_REPORT.md"`
      );
      res.send(exportBenchmarkReportMarkdown(dataset, matchedRun));
      return;
    }

    res.status(400).json({
      error: 'Unsupported export format. Use json, jsonl, results_json, csv, or report_md.',
    });
  });

  return router;
}
