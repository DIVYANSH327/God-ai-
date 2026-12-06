import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  boxesOverlap,
  computeRobotTargetPathAnalysis,
  DEFAULT_BASE_SEED,
  generateBenchmarkScenes,
  generateWarehouseScene,
  makeBBoxFromCenter,
  segmentIntersectsBox,
} from './sceneGenerator.ts';
import { renderWarehouseScenePng } from './pngRenderer.ts';
import {
  generateDatasetBundle,
  recomputeOracleAnswer,
  validateBenchmarkQuestion,
} from './questionOracle.ts';
import {
  GeminiVisionAdapter,
  OfflinePipelineTestAdapter,
} from './visionAdapters.ts';
import {
  extractDistanceMeters,
  extractYesNoToken,
  runBenchmarkEvaluation,
  scoreSingleResponse,
} from './evaluator.ts';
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
  VISIONBENCH_DATASET_VERSION,
  VISIONBENCH_GENERATOR_VERSION,
  VISIONBENCH_ORACLE_VERSION,
  VISIONBENCH_QUESTION_GEN_VERSION,
  type BenchmarkQuestion,
  type WarehouseSceneMetadata,
} from './types.ts';

test('Scene generation creates 24 reproducible warehouse scenes covering all 7 object types without solid overlap', () => {
  const scenes = generateBenchmarkScenes(24, DEFAULT_BASE_SEED);
  assert.equal(scenes.length, 24);

  const observedTypes = new Set<string>();
  const observedDifficulties = new Set<string>();
  let blockedCount = 0;
  let clearCount = 0;

  for (const scene of scenes) {
    observedDifficulties.add(scene.difficulty);
    assert.equal(scene.width, 800);
    assert.equal(scene.height, 600);
    assert.equal(scene.provenance, 'DETERMINISTIC_CODE_GENERATED');

    const solid = scene.objects.filter((o) => o.type !== 'safety_zone');
    for (const obj of scene.objects) {
      observedTypes.add(obj.type);
    }

    for (let i = 0; i < solid.length; i++) {
      for (let j = i + 1; j < solid.length; j++) {
        assert.equal(
          boxesOverlap(solid[i].bbox, solid[j].bbox, 0),
          false,
          `Solid objects ${solid[i].id} and ${solid[j].id} overlap in ${scene.sceneId}`
        );
      }
    }

    const primaryPath = scene.pathAnalyses[0];
    assert.ok(primaryPath, `Scene ${scene.sceneId} missing primary path analysis`);
    if (primaryPath.status === 'blocked') blockedCount += 1;
    else clearCount += 1;
  }

  for (const requiredType of [
    'mobile_robot',
    'box',
    'shelf',
    'barrier',
    'target_object',
    'safety_zone',
    'obstacle',
  ]) {
    assert.ok(observedTypes.has(requiredType), `Missing object type: ${requiredType}`);
  }
  assert.deepEqual([...observedDifficulties].sort(), ['easy', 'hard', 'medium']);
  assert.ok(blockedCount >= 5, `Expected balanced blocked corridors, got ${blockedCount}`);
  assert.ok(clearCount >= 5, `Expected balanced clear corridors, got ${clearCount}`);
});

test('Meaningful scene variation responds deterministically to seed, difficultyMode, and density configs', () => {
  const sparseEasy = generateDatasetBundle({
    sceneCount: 6,
    baseSeed: 111111,
    difficultyMode: 'easy',
    density: 'sparse',
  });
  const denseHard = generateDatasetBundle({
    sceneCount: 6,
    baseSeed: 111111,
    difficultyMode: 'hard',
    density: 'dense',
  });
  const diffSeed = generateDatasetBundle({
    sceneCount: 6,
    baseSeed: 222222,
    difficultyMode: 'easy',
    density: 'sparse',
  });

  assert.ok(sparseEasy.scenes.every((s) => s.difficulty === 'easy' && s.density === 'sparse'));
  assert.ok(denseHard.scenes.every((s) => s.difficulty === 'hard' && s.density === 'dense'));

  const avgObjectsSparse =
    sparseEasy.scenes.reduce((acc, s) => acc + s.objects.length, 0) / sparseEasy.scenes.length;
  const avgObjectsDense =
    denseHard.scenes.reduce((acc, s) => acc + s.objects.length, 0) / denseHard.scenes.length;
  assert.ok(
    avgObjectsDense > avgObjectsSparse + 3,
    `Expected dense/hard (${avgObjectsDense}) to have significantly more objects than sparse/easy (${avgObjectsSparse})`
  );

  // Different seeds produce meaningfully different object layouts and answers
  assert.notDeepEqual(sparseEasy.scenes[0].objects, diffSeed.scenes[0].objects);
  const ansA = sparseEasy.questions.map((q) => q.expectedAnswer);
  const ansB = diffSeed.questions.map((q) => q.expectedAnswer);
  assert.notDeepEqual(ansA, ansB);
});

test('Seed reproducibility produces byte-identical metadata, ground truth, and PNG SHA-256 hashes', () => {
  const sceneA = generateWarehouseScene({ seed: 20261206, sceneIndex: 1, difficulty: 'medium' });
  const sceneB = generateWarehouseScene({ seed: 20261206, sceneIndex: 1, difficulty: 'medium' });
  const sceneDiff = generateWarehouseScene({ seed: 20261207, sceneIndex: 1, difficulty: 'medium' });

  assert.deepEqual(sceneA, sceneB);
  assert.notDeepEqual(sceneA.objects, sceneDiff.objects);

  const pngA = renderWarehouseScenePng(sceneA);
  const pngB = renderWarehouseScenePng(sceneB);
  const pngDiff = renderWarehouseScenePng(sceneDiff);

  assert.deepEqual([...pngA.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(pngA.readUInt32BE(16), 800);
  assert.equal(pngA.readUInt32BE(20), 600);

  const hashA = crypto.createHash('sha256').update(pngA).digest('hex');
  const hashB = crypto.createHash('sha256').update(pngB).digest('hex');
  const hashDiff = crypto.createHash('sha256').update(pngDiff).digest('hex');

  assert.equal(hashA, hashB);
  assert.notEqual(hashA, hashDiff);

  const bundleA = generateDatasetBundle({ sceneCount: 6, baseSeed: 777777, difficultyMode: 'mixed', density: 'standard' });
  const bundleB = generateDatasetBundle({ sceneCount: 6, baseSeed: 777777, difficultyMode: 'mixed', density: 'standard' });
  assert.deepEqual(bundleA, bundleB);
});

test('Bounding box invariants hold for every object across all generated scenes', () => {
  const scenes = generateBenchmarkScenes(24, DEFAULT_BASE_SEED);
  for (const scene of scenes) {
    for (const obj of scene.objects) {
      const b = obj.bbox;
      assert.ok(b.xMin >= 0 && b.yMin >= 0, `${obj.id} bbox negative origin`);
      assert.ok(b.xMax <= scene.width && b.yMax <= scene.height, `${obj.id} bbox exceeds canvas`);
      assert.equal(b.width, b.xMax - b.xMin);
      assert.equal(b.height, b.yMax - b.yMin);
      assert.equal(b.width, obj.size.width);
      assert.equal(b.height, obj.size.height);
      assert.equal(obj.center.x, Math.round((b.xMin + b.xMax) / 2));
      assert.equal(obj.center.y, Math.round((b.yMin + b.yMax) / 2));
    }
  }
});

test('Question generator and independent oracle cover all 12 categories including distance estimation and safe-zone identification', () => {
  const bundle = generateDatasetBundle({ sceneCount: 24, baseSeed: DEFAULT_BASE_SEED });
  assert.equal(bundle.sceneCount, 24);
  assert.equal(bundle.datasetVersion, VISIONBENCH_DATASET_VERSION);
  assert.equal(bundle.generatorVersion, VISIONBENCH_GENERATOR_VERSION);
  assert.equal(bundle.questionGenerationVersion, VISIONBENCH_QUESTION_GEN_VERSION);
  assert.equal(bundle.oracleVersion, VISIONBENCH_ORACLE_VERSION);
  assert.equal(bundle.validationSummary.categoriesCovered.length, ALL_QUESTION_CATEGORIES.length);
  assert.ok(
    bundle.validationSummary.minTasksPerScene >= 6,
    `Expected >=6 verified tasks/scene, got ${bundle.validationSummary.minTasksPerScene}`
  );
  assert.ok(
    bundle.questions.some((q) => q.category === 'distance_estimation'),
    'Missing distance_estimation tasks'
  );
  assert.ok(
    bundle.questions.some((q) => q.category === 'safe_zone_identification'),
    'Missing safe_zone_identification tasks'
  );

  const sceneMap = new Map(bundle.scenes.map((s) => [s.sceneId, s]));
  for (const q of bundle.questions) {
    assert.equal(q.verificationStatus, 'verified');
    const scene = sceneMap.get(q.sceneId);
    assert.ok(scene, `Scene ${q.sceneId} missing`);
    const check = validateBenchmarkQuestion(scene, q);
    assert.equal(check.valid, true, `Question ${q.questionId} failed re-validation: ${check.reason}`);
    assert.equal(check.recomputedAnswer, q.expectedAnswer);
  }
});

test('Independent oracle geometry checks and ambiguity rejection block borderline, overlapping, straddling, missing, or tampered questions', () => {
  const controlledScene: WarehouseSceneMetadata = {
    sceneId: 'vb-test-controlled',
    sceneIndex: 1,
    seed: 1,
    difficulty: 'easy',
    density: 'standard',
    width: 800,
    height: 600,
    pixelsPerMeter: 40,
    imageFilename: 'vb-test-controlled.png',
    objects: [
      {
        id: 'SZ1',
        type: 'safety_zone',
        label: 'Safety Zone',
        colorName: 'emerald',
        center: { x: 150, y: 150 },
        size: { width: 140, height: 140 },
        bbox: makeBBoxFromCenter(150, 150, 140, 140),
        inSafetyZoneIds: [],
      },
      {
        id: 'R1',
        type: 'mobile_robot',
        label: 'Mobile Robot',
        colorName: 'cyan',
        center: { x: 150, y: 150 }, // cleanly inside SZ1
        size: { width: 40, height: 40 },
        bbox: makeBBoxFromCenter(150, 150, 40, 40),
        inSafetyZoneIds: ['SZ1'],
      },
      {
        id: 'T1',
        type: 'target_object',
        label: 'Target Beacon',
        colorName: 'magenta',
        center: { x: 550, y: 150 }, // exactly 400px = 10.0m from R1
        size: { width: 40, height: 40 },
        bbox: makeBBoxFromCenter(550, 150, 40, 40),
        inSafetyZoneIds: [],
      },
      {
        id: 'OB1',
        type: 'obstacle',
        label: 'Hazard Obstacle',
        colorName: 'red-orange',
        center: { x: 350, y: 150 },
        size: { width: 40, height: 40 },
        bbox: makeBBoxFromCenter(350, 150, 40, 40),
        inSafetyZoneIds: [],
      },
      {
        id: 'B1',
        type: 'box',
        label: 'Warehouse Box',
        colorName: 'amber',
        center: { x: 160, y: 310 },
        size: { width: 40, height: 40 },
        bbox: makeBBoxFromCenter(160, 310, 40, 40),
        inSafetyZoneIds: [],
      },
      {
        id: 'B2',
        type: 'box',
        label: 'Warehouse Box',
        colorName: 'amber',
        center: { x: 170, y: 315 }, // overlaps B1 and nearly equidistant to R1
        size: { width: 40, height: 40 },
        bbox: makeBBoxFromCenter(170, 315, 40, 40),
        inSafetyZoneIds: [],
      },
      {
        id: 'B3',
        type: 'box',
        label: 'Warehouse Box',
        colorName: 'amber',
        center: { x: 150, y: 220 }, // straddles bottom edge of SZ1 (yMax=220), off R1->T1 y=150 corridor
        size: { width: 40, height: 40 },
        bbox: makeBBoxFromCenter(150, 220, 40, 40),
        inSafetyZoneIds: [],
      },
      {
        id: 'T2',
        type: 'target_object',
        label: 'Target Beacon',
        colorName: 'magenta',
        center: { x: 405, y: 305 }, // within 5px of center axes -> ambiguous quadrant
        size: { width: 40, height: 40 },
        bbox: makeBBoxFromCenter(405, 305, 40, 40),
        inSafetyZoneIds: [],
      },
    ],
    relationships: [],
    obstacleLocations: [],
    pathAnalyses: [],
    provenance: 'DETERMINISTIC_CODE_GENERATED',
  };

  assert.equal(
    segmentIntersectsBox(controlledScene.objects[1].center, controlledScene.objects[2].center, controlledScene.objects[3].bbox),
    true
  );
  const path = computeRobotTargetPathAnalysis(
    controlledScene.objects[1],
    controlledScene.objects[2],
    controlledScene.objects
  );
  assert.equal(path.status, 'blocked');
  assert.deepEqual(path.blockingObstacleIds, ['OB1']);

  // Exact metric distance estimation oracle check: R1(150,150) -> T1(550,150) = 400px / 40px/m = 10.0m
  const validDistEst: BenchmarkQuestion = {
    questionId: 'q-dist-ok',
    imageId: 'vb-test-controlled.png',
    sceneId: 'vb-test-controlled',
    category: 'distance_estimation',
    difficulty: 'easy',
    questionText: 'Distance between R1 and T1 in meters?',
    expectedAnswer: '10.0',
    answerType: 'distance_meters',
    referencedObjectIds: ['R1', 'T1'],
    oracleCalculation: '',
    oracleParams: { originId: 'R1', targetId: 'T1', toleranceMeters: 0.75 },
    verificationStatus: 'verified',
    ambiguityMarginPx: null,
    validationNotes: [],
  };
  const distOracle = recomputeOracleAnswer(controlledScene, validDistEst);
  assert.equal(distOracle.ok, true);
  assert.equal(distOracle.expectedAnswer, '10.0');
  assert.equal(validateBenchmarkQuestion(controlledScene, validDistEst).valid, true);

  // Clean safe-zone containment check (R1 inside SZ1 -> yes)
  const validSafeZone: BenchmarkQuestion = {
    questionId: 'q-sz-ok',
    imageId: 'vb-test-controlled.png',
    sceneId: 'vb-test-controlled',
    category: 'safe_zone_identification',
    difficulty: 'easy',
    questionText: 'Is R1 inside SZ1?',
    expectedAnswer: 'yes',
    answerType: 'boolean_yes_no',
    referencedObjectIds: ['R1', 'SZ1'],
    oracleCalculation: '',
    oracleParams: { mode: 'inside_zone_check', subjectId: 'R1', zoneId: 'SZ1' },
    verificationStatus: 'verified',
    ambiguityMarginPx: null,
    validationNotes: [],
  };
  assert.equal(validateBenchmarkQuestion(controlledScene, validSafeZone).valid, true);

  // Straddling safety-zone boundary (B3 straddles SZ1 edge) MUST be rejected
  const straddlingZone: BenchmarkQuestion = {
    ...validSafeZone,
    questionId: 'q-sz-straddle',
    referencedObjectIds: ['B3', 'SZ1'],
    oracleParams: { mode: 'inside_zone_check', subjectId: 'B3', zoneId: 'SZ1' },
  };
  const straddleCheck = validateBenchmarkQuestion(controlledScene, straddlingZone);
  assert.equal(straddleCheck.valid, false);
  assert.equal(straddleCheck.rejectionCode, 'ambiguous_geometry');

  // Overlapping solid objects (B1 and B2 overlap) MUST be rejected with overlapping_objects
  const overlappingCheck = validateBenchmarkQuestion(controlledScene, {
    questionId: 'q-overlap',
    imageId: 'vb-test-controlled.png',
    sceneId: 'vb-test-controlled',
    category: 'distance_comparison',
    difficulty: 'easy',
    questionText: 'Closer to R1: B1 or B2?',
    expectedAnswer: 'B1',
    answerType: 'label',
    referencedObjectIds: ['R1', 'B1', 'B2'],
    oracleCalculation: '',
    oracleParams: { originId: 'R1', objectAId: 'B1', objectBId: 'B2' },
    verificationStatus: 'verified',
    ambiguityMarginPx: null,
    validationNotes: [],
  });
  assert.equal(overlappingCheck.valid, false);
  assert.equal(overlappingCheck.rejectionCode, 'overlapping_objects');

  // Ambiguous horizontal alignment (B1.x=160 vs R1.x=150 -> |dx|=10 < 45) MUST be rejected
  const ambiguousLR: BenchmarkQuestion = {
    questionId: 'q-amb-lr',
    imageId: 'vb-test-controlled.png',
    sceneId: 'vb-test-controlled',
    category: 'left_right_relation',
    difficulty: 'easy',
    questionText: 'Is B1 left or right of R1?',
    expectedAnswer: 'right',
    answerType: 'relation',
    referencedObjectIds: ['B1', 'R1'],
    oracleCalculation: '',
    oracleParams: { subjectId: 'B1', referenceId: 'R1' },
    verificationStatus: 'verified',
    ambiguityMarginPx: null,
    validationNotes: [],
  };
  const lrCheck = validateBenchmarkQuestion(controlledScene, ambiguousLR);
  assert.equal(lrCheck.valid, false);
  assert.equal(lrCheck.rejectionCode, 'ambiguous_geometry');

  // Ambiguous quadrant near center axis (T2 at 405,305) MUST be rejected
  const ambiguousQuad: BenchmarkQuestion = {
    questionId: 'q-amb-quad',
    imageId: 'vb-test-controlled.png',
    sceneId: 'vb-test-controlled',
    category: 'target_object_location',
    difficulty: 'easy',
    questionText: 'Which quadrant is T2 in?',
    expectedAnswer: 'bottom-right',
    answerType: 'quadrant',
    referencedObjectIds: ['T2'],
    oracleCalculation: '',
    oracleParams: { targetId: 'T2' },
    verificationStatus: 'verified',
    ambiguityMarginPx: null,
    validationNotes: [],
  };
  assert.equal(validateBenchmarkQuestion(controlledScene, ambiguousQuad).valid, false);

  // Tampered expectedAnswer MUST be rejected with oracle_mismatch
  const tamperedPath: BenchmarkQuestion = {
    questionId: 'q-tampered-path',
    imageId: 'vb-test-controlled.png',
    sceneId: 'vb-test-controlled',
    category: 'path_blocked_or_clear',
    difficulty: 'easy',
    questionText: 'Is R1 -> T1 blocked or clear?',
    expectedAnswer: 'clear',
    answerType: 'boolean_path',
    referencedObjectIds: ['R1', 'T1'],
    oracleCalculation: '',
    oracleParams: { robotId: 'R1', targetId: 'T1' },
    verificationStatus: 'verified',
    ambiguityMarginPx: null,
    validationNotes: [],
  };
  const recomputed = recomputeOracleAnswer(controlledScene, tamperedPath);
  assert.equal(recomputed.ok, true);
  assert.equal(recomputed.expectedAnswer, 'blocked');
  const tamperCheck = validateBenchmarkQuestion(controlledScene, tamperedPath);
  assert.equal(tamperCheck.valid, false);
  assert.equal(tamperCheck.rejectionCode, 'oracle_mismatch');
});

test('Scoring engine and response parsers handle counts, meter tolerances, yes/no safe zones, spatial synonyms, hallucinations, and invalid responses', () => {
  assert.equal(extractDistanceMeters('approximately 8.4 meters'), 8.4);
  assert.equal(extractDistanceMeters('~10.2m'), 10.2);
  assert.equal(extractYesNoToken('Yes, R1 is completely inside SZ1.'), 'yes');
  assert.equal(extractYesNoToken('No, it is outside the safety zone.'), 'no');

  const bundle = generateDatasetBundle({ sceneCount: 4, baseSeed: DEFAULT_BASE_SEED });
  const scene = bundle.scenes[0];
  const countQ = bundle.questions.find((q) => q.sceneId === scene.sceneId && q.category === 'object_counting')!;
  const lrQ = bundle.questions.find((q) => q.sceneId === scene.sceneId && q.category === 'left_right_relation')!;
  const pathQ = bundle.questions.find((q) => q.sceneId === scene.sceneId && q.category === 'path_blocked_or_clear')!;
  const nearQ = bundle.questions.find((q) => q.sceneId === scene.sceneId && q.category === 'nearest_object')!;
  const distEstQ = bundle.questions.find((q) => q.sceneId === scene.sceneId && q.category === 'distance_estimation')!;

  // Exact match
  const exactScore = scoreSingleResponse(countQ, scene, countQ.expectedAnswer);
  assert.equal(exactScore.exactMatch, true);
  assert.equal(exactScore.isCorrect, true);
  assert.equal(exactScore.errorCategory, 'none');

  // Distance estimation within tolerance (±0.75m)
  const expectedM = Number.parseFloat(distEstQ.expectedAnswer);
  const withinTol = scoreSingleResponse(distEstQ, scene, `About ${(expectedM + 0.4).toFixed(1)} meters`);
  assert.equal(withinTol.isCorrect, true);
  assert.equal(withinTol.numericMatch, true);
  assert.equal(withinTol.errorCategory, 'none');

  // Distance estimation outside tolerance -> distance_estimation_error
  const outsideTol = scoreSingleResponse(distEstQ, scene, `${(expectedM + 2.5).toFixed(1)}m`);
  assert.equal(outsideTol.isCorrect, false);
  assert.equal(outsideTol.errorCategory, 'distance_estimation_error');

  // Wrong count classification
  const wrongCount = scoreSingleResponse(countQ, scene, String(Number(countQ.expectedAnswer) + 2));
  assert.equal(wrongCount.isCorrect, false);
  assert.equal(wrongCount.errorCategory, 'wrong_count');

  // Normalized spatial match
  const normSpatial = scoreSingleResponse(lrQ, scene, `The robot is to the ${lrQ.expectedAnswer} of the target.`);
  assert.equal(normSpatial.isCorrect, true);
  assert.equal(normSpatial.spatialMatch, true);

  // Incorrect spatial relation
  const wrongSpatial = scoreSingleResponse(lrQ, scene, lrQ.expectedAnswer === 'left' ? 'right' : 'left');
  assert.equal(wrongSpatial.isCorrect, false);
  assert.equal(wrongSpatial.errorCategory, 'incorrect_spatial_relation');

  // Missed obstacle / path status error
  const wrongPath = scoreSingleResponse(pathQ, scene, pathQ.expectedAnswer === 'blocked' ? 'clear' : 'blocked');
  assert.equal(wrongPath.isCorrect, false);
  assert.equal(wrongPath.errorCategory, 'missed_obstacle');

  // Hallucinated non-existent object ID
  const hallucinated = scoreSingleResponse(nearQ, scene, 'B99');
  assert.equal(hallucinated.isCorrect, false);
  assert.equal(hallucinated.errorCategory, 'hallucinated_object');

  // Invalid / unparseable response
  const invalid = scoreSingleResponse(countQ, scene, 'Unable to determine from image.');
  assert.equal(invalid.isInvalidResponse, true);
  assert.equal(invalid.isCorrect, false);
  assert.equal(invalid.errorCategory, 'invalid_response');
});

test('Evaluation pipeline enforces honest provenance, full reproducibility metadata, and competition metrics', async () => {
  const bundle = generateDatasetBundle({ sceneCount: 6, baseSeed: DEFAULT_BASE_SEED });

  const unconfiguredGemini = new GeminiVisionAdapter('');
  assert.equal(unconfiguredGemini.isAvailable(), false);
  assert.equal(unconfiguredGemini.isSimulated, false);
  await assert.rejects(
    () => runBenchmarkEvaluation({ dataset: bundle, adapter: unconfiguredGemini }),
    /not available/i
  );

  const offline = new OfflinePipelineTestAdapter();
  const run1 = await runBenchmarkEvaluation({ dataset: bundle, adapter: offline });
  const run2 = await runBenchmarkEvaluation({ dataset: bundle, adapter: offline });

  assert.equal(run1.isSimulated, true);
  assert.equal(run1.providerKind, 'offline_test_harness');
  assert.match(run1.dataProvenanceBanner, /NOT real AI/i);
  assert.equal(run1.evaluatedResponses, bundle.questions.length);
  assert.equal(run1.overallAccuracy, run2.overallAccuracy);
  assert.equal(run1.spatialReasoningAccuracy, run2.spatialReasoningAccuracy);
  assert.equal(run1.objectCountingAccuracy, run2.objectCountingAccuracy);
  assert.equal(run1.distanceEstimationAccuracy, run2.distanceEstimationAccuracy);
  assert.equal(run1.ambiguityRejectionRate, bundle.validationSummary.ambiguityRejectionRate);
  assert.ok(run1.latencyStats.avgMs > 0);
  assert.ok(run1.latencyStats.p95Ms >= run1.latencyStats.minMs);
  assert.equal(run1.reproducibility.randomSeed, DEFAULT_BASE_SEED);
  assert.equal(run1.reproducibility.datasetVersion, VISIONBENCH_DATASET_VERSION);
  assert.equal(run1.reproducibility.oracleVersion, VISIONBENCH_ORACLE_VERSION);
  assert.equal(run1.reproducibility.modelIdentifier, offline.modelId);
  assert.ok(run1.categoryMetrics.length >= 10);
});

test('Exporters generate valid JSON, SAMPLE_TASKS.jsonl, SAMPLE_RESULTS.json, CSV, and all submission docs', async () => {
  const bundle = generateDatasetBundle({ sceneCount: 4, baseSeed: DEFAULT_BASE_SEED });
  const run = await runBenchmarkEvaluation({
    dataset: bundle,
    adapter: new OfflinePipelineTestAdapter(),
  });

  const jsonText = exportDatasetJson(bundle);
  const parsedJson = JSON.parse(jsonText);
  assert.equal(parsedJson.sceneCount, 4);
  assert.equal(parsedJson.questions.length, bundle.questions.length);

  const jsonlText = exportDatasetJsonl(bundle);
  const jsonlLines = jsonlText.trim().split('\n');
  assert.equal(jsonlLines.length, bundle.questions.length);
  for (const line of jsonlLines) {
    const rec = JSON.parse(line);
    assert.ok(rec.questionId && rec.expectedAnswer !== undefined && rec.datasetVersion);
  }

  const resultsJson = JSON.parse(exportEvaluationResultsJson(run));
  assert.equal(resultsJson.reproducibility.randomSeed, DEFAULT_BASE_SEED);
  assert.equal(resultsJson.results.length, run.results.length);

  const csvText = exportDatasetCsv(bundle, run);
  const csvLines = csvText.trim().split('\n');
  assert.equal(csvLines.length, bundle.questions.length + 1);
  assert.match(csvLines[0], /questionId,imageId,sceneId,.*latencyMs,errorCategory/);

  const mdText = exportBenchmarkReportMarkdown(bundle, run);
  assert.match(mdText, /GOD-X VisionBench Pro/);
  assert.match(mdText, /PROVENANCE DISCLOSURE/);
  assert.match(mdText, /Distance Estimation Accuracy/);
  assert.match(mdText, /Rejection Code Breakdown/);

  // Verify all submission document builders produce non-empty grounded documentation
  assert.match(buildSubmissionReadme(bundle, run), /SAMPLE_TASKS\.jsonl/);
  assert.match(buildArchitectureDoc(bundle), /Independent Answer Oracle/);
  assert.match(buildMethodologyDoc(bundle), /distance_estimation/);
  assert.match(buildDatasetCardDoc(bundle, run), /Object Ontology/);
  assert.match(buildRunInstructionsDoc(bundle), /generateSubmission\.ts/);
});
