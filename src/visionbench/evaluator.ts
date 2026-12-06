import { renderWarehouseScenePng } from './pngRenderer.ts';
import { ORACLE_THRESHOLDS } from './questionOracle.ts';
import {
  ALL_QUESTION_CATEGORIES,
  QUESTION_CATEGORY_LABELS,
  type BenchmarkEvaluationRun,
  type BenchmarkQuestion,
  type CategoryAccuracyMetric,
  type ErrorBreakdownMetric,
  type ErrorCategory,
  type GeneratedDatasetBundle,
  type LatencyStats,
  type QuestionCategory,
  type ScoredResponseRecord,
  type WarehouseSceneMetadata,
} from './types.ts';
import type { VisionModelAdapter } from './visionAdapters.ts';

const NUMBER_WORDS: Record<string, number> = {
  zero: 0,
  none: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};

const INVALID_RESPONSE_PATTERNS = [
  /unable to/i,
  /cannot determine/i,
  /can't determine/i,
  /not sure/i,
  /unclear/i,
  /i don't know/i,
  /\[empty_response\]/i,
  /error:/i,
];

const SPATIAL_REASONING_CATEGORIES: ReadonlySet<QuestionCategory> = new Set([
  'left_right_relation',
  'above_below_relation',
  'target_object_location',
  'safe_zone_identification',
  'path_blocked_or_clear',
  'multi_step_spatial_reasoning',
]);

export const ERROR_CATEGORY_LABELS: Record<Exclude<ErrorCategory, 'none'>, string> = {
  wrong_count: 'Wrong Count',
  missed_object: 'Missed Object',
  incorrect_spatial_relation: 'Incorrect Spatial Relation',
  distance_estimation_error: 'Distance Estimation Error',
  missed_obstacle: 'Missed Obstacle / Blocked Path',
  hallucinated_object: 'Hallucinated Object ID',
  invalid_response: 'Invalid / Unparseable Response',
  other_mismatch: 'Other Mismatch',
};

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function normalizeAnswerText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[`"'.,!?;:()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractNumericValue(raw: string): number | null {
  const norm = normalizeAnswerText(raw);
  if (!norm) return null;
  const digitMatch = norm.match(/\b(\d+)\b/);
  if (digitMatch) {
    return Number.parseInt(digitMatch[1], 10);
  }
  for (const token of norm.split(' ')) {
    if (token in NUMBER_WORDS) {
      return NUMBER_WORDS[token];
    }
  }
  return null;
}

/**
 * Extracts a decimal meter distance from responses like "8.4", "8.4m", "approximately 8.5 meters".
 */
export function extractDistanceMeters(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/(?:~|≈)?\s*(\d+(?:\.\d+)?)\s*(?:m\b|meters?\b|metres?\b)?/i);
  if (match) {
    const val = Number.parseFloat(match[1]);
    if (Number.isFinite(val)) return round2(val);
  }
  const intFallback = extractNumericValue(trimmed);
  return intFallback !== null ? intFallback : null;
}

export function extractYesNoToken(raw: string): 'yes' | 'no' | null {
  const norm = normalizeAnswerText(raw);
  if (!norm) return null;
  if (/\b(yes|true|inside|contained)\b/.test(norm) && !/\b(not inside|outside|no)\b/.test(norm)) {
    return 'yes';
  }
  if (/\b(no|false|outside|not inside)\b/.test(norm)) {
    return 'no';
  }
  return null;
}

export function extractObjectIdToken(raw: string): string | null {
  const match = raw.toUpperCase().match(/\b(SZ\d+|BR\d+|OB\d+|R\d+|B\d+|S\d+|T\d+)\b/);
  return match ? match[1] : null;
}

export function extractSpatialToken(raw: string): string | null {
  const norm = normalizeAnswerText(raw);
  const quadMap: Array<[RegExp, string]> = [
    [/\b(top[\s-]+left|upper[\s-]+left|north[\s-]*west)\b/, 'top-left'],
    [/\b(top[\s-]+right|upper[\s-]+right|north[\s-]*east)\b/, 'top-right'],
    [/\b(bottom[\s-]+left|lower[\s-]+left|south[\s-]*west)\b/, 'bottom-left'],
    [/\b(bottom[\s-]+right|lower[\s-]+right|south[\s-]*east)\b/, 'bottom-right'],
  ];
  for (const [regex, canonical] of quadMap) {
    if (regex.test(norm)) return canonical;
  }

  const dirMap: Array<[RegExp, string]> = [
    [/\b(left|west)\b/, 'left'],
    [/\b(right|east)\b/, 'right'],
    [/\b(above|north|higher|upper|top)\b/, 'above'],
    [/\b(below|south|lower|under|bottom)\b/, 'below'],
    [/\b(blocked|obstructed|impassable)\b/, 'blocked'],
    [/\b(clear|unobstructed|open|free|passable)\b/, 'clear'],
  ];
  for (const [regex, canonical] of dirMap) {
    if (regex.test(norm)) return canonical;
  }
  return null;
}

export function computeLatencyStats(latencies: number[]): LatencyStats {
  if (latencies.length === 0) {
    return { avgMs: 0, minMs: 0, maxMs: 0, p95Ms: 0, totalMs: 0 };
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  const totalMs = sorted.reduce((acc, v) => acc + v, 0);
  const avgMs = round1(totalMs / sorted.length);
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return {
    avgMs,
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1],
    p95Ms: sorted[p95Idx],
    totalMs,
  };
}

export function scoreSingleResponse(
  question: BenchmarkQuestion,
  scene: WarehouseSceneMetadata,
  rawModelResponse: string,
  latencyMs = 0,
  modelError: string | null = null,
  distanceToleranceMeters: number = ORACLE_THRESHOLDS.DISTANCE_ESTIMATION_TOLERANCE_METERS
): ScoredResponseRecord {
  const rawTrimmed = rawModelResponse.trim();
  const expectedNorm = normalizeAnswerText(question.expectedAnswer);
  const rawNorm = normalizeAnswerText(rawTrimmed);

  const exactMatch = rawTrimmed === question.expectedAnswer;
  const looksExplicitlyInvalid =
    rawTrimmed.length === 0 || INVALID_RESPONSE_PATTERNS.some((re) => re.test(rawTrimmed));

  let normalizedModelAnswer = rawNorm;
  let numericMatch: boolean | null = null;
  let spatialMatch: boolean | null = null;
  let numericErrorMeters: number | null = null;
  let toleranceMeters: number | null = null;
  let normalizedMatch = false;
  let isInvalidResponse = looksExplicitlyInvalid;

  if (question.answerType === 'number') {
    const expectedNum = Number.parseInt(question.expectedAnswer, 10);
    const parsedNum = extractNumericValue(rawTrimmed);
    if (parsedNum === null || looksExplicitlyInvalid) {
      isInvalidResponse = true;
      numericMatch = false;
    } else {
      normalizedModelAnswer = String(parsedNum);
      numericMatch = parsedNum === expectedNum;
      normalizedMatch = numericMatch;
      isInvalidResponse = false;
    }
  } else if (question.answerType === 'distance_meters') {
    const expectedMeters = Number.parseFloat(question.expectedAnswer);
    const configuredTol =
      typeof question.oracleParams.toleranceMeters === 'number'
        ? question.oracleParams.toleranceMeters
        : distanceToleranceMeters;
    toleranceMeters = configuredTol;
    const parsedMeters = looksExplicitlyInvalid ? null : extractDistanceMeters(rawTrimmed);
    if (parsedMeters === null || !Number.isFinite(expectedMeters)) {
      isInvalidResponse = true;
      numericMatch = false;
    } else {
      normalizedModelAnswer = parsedMeters.toFixed(1);
      numericErrorMeters = round2(Math.abs(parsedMeters - expectedMeters));
      numericMatch = numericErrorMeters <= configuredTol;
      normalizedMatch = numericMatch;
      isInvalidResponse = false;
    }
  } else if (question.answerType === 'boolean_yes_no') {
    const parsedYn = looksExplicitlyInvalid ? null : extractYesNoToken(rawTrimmed);
    if (!parsedYn) {
      isInvalidResponse = true;
      spatialMatch = false;
    } else {
      normalizedModelAnswer = parsedYn;
      spatialMatch = parsedYn === expectedNorm;
      normalizedMatch = spatialMatch;
      isInvalidResponse = false;
    }
  } else if (
    question.answerType === 'relation' ||
    question.answerType === 'quadrant' ||
    question.answerType === 'boolean_path'
  ) {
    const parsedSpatial = looksExplicitlyInvalid ? null : extractSpatialToken(rawTrimmed);
    if (!parsedSpatial) {
      isInvalidResponse = true;
      spatialMatch = false;
    } else {
      normalizedModelAnswer = parsedSpatial;
      spatialMatch = parsedSpatial === expectedNorm;
      normalizedMatch = spatialMatch;
      isInvalidResponse = false;
    }
  } else if (question.answerType === 'label') {
    const parsedId = looksExplicitlyInvalid ? null : extractObjectIdToken(rawTrimmed);
    if (parsedId) {
      normalizedModelAnswer = parsedId;
      normalizedMatch = parsedId.toLowerCase() === expectedNorm;
      isInvalidResponse = false;
    } else if (!looksExplicitlyInvalid && /\bnone\b/i.test(rawTrimmed)) {
      normalizedModelAnswer = 'none';
      normalizedMatch = expectedNorm === 'none';
      isInvalidResponse = false;
    } else {
      normalizedMatch = !looksExplicitlyInvalid && rawNorm === expectedNorm;
      if (!normalizedMatch) {
        isInvalidResponse = true;
      }
    }
  } else {
    normalizedMatch = !looksExplicitlyInvalid && rawNorm === expectedNorm;
  }

  const isCorrect = !isInvalidResponse && (exactMatch || normalizedMatch);

  let errorCategory: ErrorCategory = 'none';
  let errorExplanation = 'Matches independent oracle ground truth.';

  if (!isCorrect) {
    const validSceneIds = new Set(scene.objects.map((o) => o.id.toUpperCase()));
    const extractedId = extractObjectIdToken(rawTrimmed);

    if (isInvalidResponse) {
      errorCategory = 'invalid_response';
      errorExplanation = `Model produced an invalid or unparseable response ("${rawTrimmed.slice(0, 80)}") instead of a valid ${question.answerType} answer.`;
    } else if (question.category === 'object_counting') {
      errorCategory = 'wrong_count';
      errorExplanation = `Count mismatch: oracle verified ${question.expectedAnswer}, model predicted ${normalizedModelAnswer}.`;
    } else if (question.category === 'distance_estimation') {
      errorCategory = 'distance_estimation_error';
      errorExplanation = `Distance estimate outside ±${toleranceMeters ?? distanceToleranceMeters}m tolerance: oracle verified ${question.expectedAnswer}m, model predicted ${normalizedModelAnswer}m (error ${numericErrorMeters ?? '?'}m).`;
    } else if (
      question.category === 'left_right_relation' ||
      question.category === 'above_below_relation' ||
      question.category === 'target_object_location' ||
      question.category === 'safe_zone_identification' ||
      question.category === 'multi_step_spatial_reasoning'
    ) {
      if (extractedId && !validSceneIds.has(extractedId)) {
        errorCategory = 'hallucinated_object';
        errorExplanation = `Hallucinated object ID "${extractedId}" — no such object exists in scene ${scene.sceneId}.`;
      } else {
        errorCategory = 'incorrect_spatial_relation';
        errorExplanation = `Spatial relation error: expected "${question.expectedAnswer}", model predicted "${normalizedModelAnswer}".`;
      }
    } else if (extractedId && !validSceneIds.has(extractedId)) {
      errorCategory = 'hallucinated_object';
      errorExplanation = `Hallucinated object ID "${extractedId}" — no such object exists in scene ${scene.sceneId}.`;
    } else if (
      question.category === 'obstacle_identification' ||
      question.category === 'path_blocked_or_clear'
    ) {
      errorCategory = 'missed_obstacle';
      errorExplanation = `Obstacle/path failure: expected "${question.expectedAnswer}", model predicted "${normalizedModelAnswer}".`;
    } else if (
      normalizedModelAnswer === 'none' ||
      question.category === 'object_identification' ||
      question.category === 'nearest_object' ||
      question.category === 'distance_comparison'
    ) {
      errorCategory = 'missed_object';
      errorExplanation = `Missed target/nearest object: oracle verified "${question.expectedAnswer}", model predicted "${normalizedModelAnswer}".`;
    } else {
      errorCategory = 'other_mismatch';
      errorExplanation = `Expected "${question.expectedAnswer}", received "${normalizedModelAnswer}".`;
    }
  }

  return {
    questionId: question.questionId,
    imageId: question.imageId,
    sceneId: question.sceneId,
    category: question.category,
    difficulty: question.difficulty,
    questionText: question.questionText,
    expectedAnswer: question.expectedAnswer,
    answerType: question.answerType,
    oracleCalculation: question.oracleCalculation,
    rawModelResponse: rawTrimmed,
    normalizedModelAnswer,
    exactMatch,
    normalizedMatch,
    numericMatch,
    spatialMatch,
    numericErrorMeters,
    toleranceMeters,
    isInvalidResponse,
    isCorrect,
    errorCategory,
    errorExplanation,
    modelError,
    latencyMs,
  };
}

export interface RunBenchmarkEvaluationOptions {
  dataset: GeneratedDatasetBundle;
  adapter: VisionModelAdapter;
  maxQuestions?: number;
  distanceToleranceMeters?: number;
}

function computeSubsetAccuracy(records: ScoredResponseRecord[]): number {
  if (records.length === 0) return 0;
  const correct = records.filter((r) => r.isCorrect).length;
  return round1((correct / records.length) * 100);
}

export async function runBenchmarkEvaluation(
  options: RunBenchmarkEvaluationOptions
): Promise<BenchmarkEvaluationRun> {
  const { dataset, adapter } = options;
  if (!adapter.isAvailable()) {
    throw new Error(
      `Adapter '${adapter.name}' is not available in this environment. Check required API keys or choose the Offline Pipeline Test Harness.`
    );
  }

  const distanceToleranceMeters =
    options.distanceToleranceMeters ?? ORACLE_THRESHOLDS.DISTANCE_ESTIMATION_TOLERANCE_METERS;

  const sceneMap = new Map<string, WarehouseSceneMetadata>();
  for (const s of dataset.scenes) {
    sceneMap.set(s.sceneId, s);
  }

  const verifiedQuestions = dataset.questions.filter((q) => q.verificationStatus === 'verified');
  const selectedQuestions =
    options.maxQuestions && options.maxQuestions > 0
      ? verifiedQuestions.slice(0, options.maxQuestions)
      : verifiedQuestions;

  const pngCache = new Map<string, Buffer>();
  const getScenePng = (scene: WarehouseSceneMetadata): Buffer => {
    const cached = pngCache.get(scene.sceneId);
    if (cached) return cached;
    const buf = renderWarehouseScenePng(scene);
    pngCache.set(scene.sceneId, buf);
    return buf;
  };

  const results: ScoredResponseRecord[] = new Array(selectedQuestions.length);
  const concurrency = adapter.isSimulated ? 1 : 4;
  let nextIdx = 0;

  const worker = async () => {
    while (true) {
      const current = nextIdx;
      nextIdx += 1;
      if (current >= selectedQuestions.length) break;

      const question = selectedQuestions[current];
      const scene = sceneMap.get(question.sceneId);
      if (!scene) continue;
      const pngBuf = getScenePng(scene);

      let rawResponse = '';
      let latencyMs = 0;
      let modelError: string | null = null;
      const started = Date.now();
      try {
        const output = await adapter.answerQuestion({
          imagePngBuffer: pngBuf,
          imageId: question.imageId,
          question,
          sceneForOfflineHarnessOnly: adapter.isSimulated ? scene : undefined,
        });
        rawResponse = output.rawResponse;
        latencyMs = output.latencyMs;
        modelError = output.modelError ?? null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        rawResponse = `ERROR: ${msg}`;
        modelError = msg;
        latencyMs = Math.max(1, Date.now() - started);
      }

      results[current] = scoreSingleResponse(
        question,
        scene,
        rawResponse,
        latencyMs,
        modelError,
        distanceToleranceMeters
      );
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, selectedQuestions.length) }, () => worker())
  );
  const finalizedResults = results.filter((r): r is ScoredResponseRecord => Boolean(r));

  const evaluatedResponses = finalizedResults.length;
  const correctCount = finalizedResults.filter((r) => r.isCorrect).length;
  const exactMatchCount = finalizedResults.filter((r) => r.exactMatch).length;
  const invalidResponseCount = finalizedResults.filter((r) => r.isInvalidResponse).length;
  const overallAccuracy = computeSubsetAccuracy(finalizedResults);
  const invalidResponseRate =
    evaluatedResponses > 0 ? round1((invalidResponseCount / evaluatedResponses) * 100) : 0;
  const errorRate =
    evaluatedResponses > 0 ? round1(((evaluatedResponses - correctCount) / evaluatedResponses) * 100) : 0;

  const spatialResults = finalizedResults.filter((r) => SPATIAL_REASONING_CATEGORIES.has(r.category));
  const countingResults = finalizedResults.filter((r) => r.category === 'object_counting');
  const distanceEstResults = finalizedResults.filter((r) => r.category === 'distance_estimation');
  const distanceFallbackResults =
    distanceEstResults.length > 0
      ? distanceEstResults
      : finalizedResults.filter((r) => r.category === 'distance_comparison');

  const spatialReasoningAccuracy = computeSubsetAccuracy(spatialResults);
  const objectCountingAccuracy = computeSubsetAccuracy(countingResults);
  const distanceEstimationAccuracy = computeSubsetAccuracy(distanceFallbackResults);
  const latencyStats = computeLatencyStats(finalizedResults.map((r) => r.latencyMs));

  const categoryMetrics: CategoryAccuracyMetric[] = ALL_QUESTION_CATEGORIES.map((category) => {
    const catResults = finalizedResults.filter((r) => r.category === category);
    const catCorrect = catResults.filter((r) => r.isCorrect).length;
    const total = catResults.length;
    return {
      category,
      label: QUESTION_CATEGORY_LABELS[category],
      total,
      correct: catCorrect,
      errors: total - catCorrect,
      accuracy: total > 0 ? round1((catCorrect / total) * 100) : 0,
    };
  }).filter((m) => m.total > 0);

  const errorKeys: Array<Exclude<ErrorCategory, 'none'>> = [
    'wrong_count',
    'missed_object',
    'incorrect_spatial_relation',
    'distance_estimation_error',
    'missed_obstacle',
    'hallucinated_object',
    'invalid_response',
    'other_mismatch',
  ];

  const errorBreakdown: ErrorBreakdownMetric[] = errorKeys.map((errorCategory) => ({
    errorCategory,
    label: ERROR_CATEGORY_LABELS[errorCategory],
    count: finalizedResults.filter((r) => r.errorCategory === errorCategory).length,
  }));

  const createdAt = new Date().toISOString();
  const runId = `vbrun-${dataset.baseSeed}-${adapter.id}-${Date.now().toString(36)}`;
  const dataProvenanceBanner = adapter.isSimulated
    ? 'SIMULATED OFFLINE TEST HARNESS — Deterministic pipeline verification ONLY. These scores are NOT real AI model performance.'
    : `REAL AI MODEL EVALUATION — Evaluated live via ${adapter.modelId} using PNG images and questions only (zero metadata leakage).`;

  return {
    runId,
    createdAt,
    baseSeed: dataset.baseSeed,
    sceneCount: dataset.sceneCount,
    adapterId: adapter.id,
    adapterName: adapter.name,
    modelId: adapter.modelId,
    providerKind: adapter.providerKind,
    isSimulated: adapter.isSimulated,
    dataProvenanceBanner,
    reproducibility: {
      randomSeed: dataset.baseSeed,
      sceneConfig: dataset.sceneConfig,
      datasetVersion: dataset.datasetVersion,
      generatorVersion: dataset.generatorVersion,
      questionGenerationVersion: dataset.questionGenerationVersion,
      oracleVersion: dataset.oracleVersion,
      modelIdentifier: adapter.modelId,
      timestamp: createdAt,
      evaluationConfig: {
        adapterId: adapter.id,
        modelId: adapter.modelId,
        maxQuestions: selectedQuestions.length,
        distanceToleranceMeters,
        concurrency,
      },
    },
    totalQuestions: dataset.questions.length,
    verifiedQuestions: verifiedQuestions.length,
    evaluatedResponses,
    correctCount,
    exactMatchCount,
    invalidResponseCount,
    invalidResponseRate,
    overallAccuracy,
    spatialReasoningAccuracy,
    objectCountingAccuracy,
    distanceEstimationAccuracy,
    ambiguityRejectionRate: dataset.validationSummary.ambiguityRejectionRate,
    invalidQuestionRate: dataset.validationSummary.invalidQuestionRate,
    errorRate,
    latencyStats,
    categoryMetrics,
    errorBreakdown,
    results: finalizedResults,
  };
}
