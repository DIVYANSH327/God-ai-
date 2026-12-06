export const VISIONBENCH_VERSION = '2.0.0-pro';
export const VISIONBENCH_DATASET_VERSION = '2.0.0';
export const VISIONBENCH_GENERATOR_VERSION = '2.0.0';
export const VISIONBENCH_QUESTION_GEN_VERSION = '2.0.0';
export const VISIONBENCH_ORACLE_VERSION = '2.0.0';

export type SceneDifficulty = 'easy' | 'medium' | 'hard';
export type SceneDifficultyMode = 'mixed' | SceneDifficulty;
export type SceneDensity = 'sparse' | 'standard' | 'dense';

export interface SceneGenerationConfig {
  baseSeed: number;
  sceneCount: number;
  difficultyMode: SceneDifficultyMode;
  density: SceneDensity;
  width: number;
  height: number;
  pixelsPerMeter: number;
}

export type WarehouseObjectType =
  | 'mobile_robot'
  | 'box'
  | 'shelf'
  | 'barrier'
  | 'target_object'
  | 'safety_zone'
  | 'obstacle';

export interface Point2D {
  x: number;
  y: number;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

export interface WarehouseObject {
  id: string;
  type: WarehouseObjectType;
  label: string;
  colorName: string;
  center: Point2D;
  size: {
    width: number;
    height: number;
  };
  bbox: BoundingBox;
  headingDeg?: number;
  inSafetyZoneIds: string[];
}

export interface ObjectRelationship {
  fromId: string;
  toId: string;
  horizontal: 'left_of' | 'right_of' | 'aligned';
  vertical: 'above' | 'below' | 'aligned';
  dx: number;
  dy: number;
  distancePx: number;
  distanceMeters: number;
}

export interface ObstacleLocationRecord {
  id: string;
  type: 'obstacle' | 'barrier';
  label: string;
  center: Point2D;
  bbox: BoundingBox;
}

export interface RobotTargetPathAnalysis {
  robotId: string;
  targetId: string;
  directDistancePx: number;
  directDistanceMeters: number;
  robotRadiusPx: number;
  status: 'blocked' | 'clear';
  blockingObstacleIds: string[];
  minClearancePx: number;
  ambiguousBorderline: boolean;
}

export interface WarehouseSceneMetadata {
  sceneId: string;
  sceneIndex: number;
  seed: number;
  difficulty: SceneDifficulty;
  density?: SceneDensity;
  width: number;
  height: number;
  pixelsPerMeter: number;
  imageFilename: string;
  objects: WarehouseObject[];
  relationships: ObjectRelationship[];
  obstacleLocations: ObstacleLocationRecord[];
  pathAnalyses: RobotTargetPathAnalysis[];
  provenance: 'DETERMINISTIC_CODE_GENERATED';
}

export type QuestionCategory =
  | 'object_counting'
  | 'object_identification'
  | 'left_right_relation'
  | 'above_below_relation'
  | 'nearest_object'
  | 'distance_comparison'
  | 'distance_estimation'
  | 'safe_zone_identification'
  | 'obstacle_identification'
  | 'path_blocked_or_clear'
  | 'target_object_location'
  | 'multi_step_spatial_reasoning';

export const ALL_QUESTION_CATEGORIES: readonly QuestionCategory[] = [
  'object_counting',
  'object_identification',
  'left_right_relation',
  'above_below_relation',
  'nearest_object',
  'distance_comparison',
  'distance_estimation',
  'safe_zone_identification',
  'obstacle_identification',
  'path_blocked_or_clear',
  'target_object_location',
  'multi_step_spatial_reasoning',
] as const;

export const QUESTION_CATEGORY_LABELS: Record<QuestionCategory, string> = {
  object_counting: 'Object Counting',
  object_identification: 'Object Identification',
  left_right_relation: 'Left / Right Spatial',
  above_below_relation: 'Above / Below Spatial',
  nearest_object: 'Nearest Object',
  distance_comparison: 'Distance Comparison',
  distance_estimation: 'Distance Estimation (m)',
  safe_zone_identification: 'Safe-Zone Identification',
  obstacle_identification: 'Obstacle Identification',
  path_blocked_or_clear: 'Path Blocked / Clear',
  target_object_location: 'Target Location',
  multi_step_spatial_reasoning: 'Multi-Step Navigation',
};

export type AnswerType =
  | 'number'
  | 'distance_meters'
  | 'label'
  | 'relation'
  | 'boolean_path'
  | 'boolean_yes_no'
  | 'quadrant'
  | 'composite';

export type VerificationStatus = 'verified' | 'rejected';

export type RejectionCode =
  | 'insufficient_evidence'
  | 'multiple_answers'
  | 'overlapping_objects'
  | 'unsupported_scene'
  | 'ambiguous_geometry'
  | 'oracle_mismatch';

export interface BenchmarkQuestion {
  questionId: string;
  imageId: string;
  sceneId: string;
  category: QuestionCategory;
  difficulty: SceneDifficulty;
  questionText: string;
  expectedAnswer: string;
  answerType: AnswerType;
  allowedAnswers?: string[];
  referencedObjectIds: string[];
  oracleCalculation: string;
  oracleParams: Record<string, string | number | boolean | string[]>;
  verificationStatus: VerificationStatus;
  ambiguityMarginPx: number | null;
  validationNotes: string[];
}

export interface RejectedQuestionCandidate {
  sceneId: string;
  category: QuestionCategory;
  questionText: string;
  rejectionCode: RejectionCode;
  reason: string;
}

export interface ValidationSummary {
  totalGeneratedCandidates: number;
  verifiedCount: number;
  rejectedCount: number;
  ambiguityRejectionRate: number;
  invalidQuestionRate: number;
  rejectionBreakdown: Record<RejectionCode, number>;
  rejectionReasons: Array<{
    sceneId: string;
    category: QuestionCategory;
    rejectionCode: RejectionCode;
    reason: string;
  }>;
  categoriesCovered: QuestionCategory[];
  minTasksPerScene: number;
  maxTasksPerScene: number;
}

export type EvaluationProviderKind = 'real_ai' | 'offline_test_harness';

export type ErrorCategory =
  | 'none'
  | 'wrong_count'
  | 'missed_object'
  | 'incorrect_spatial_relation'
  | 'distance_estimation_error'
  | 'missed_obstacle'
  | 'hallucinated_object'
  | 'invalid_response'
  | 'other_mismatch';

export interface ScoredResponseRecord {
  questionId: string;
  imageId: string;
  sceneId: string;
  category: QuestionCategory;
  difficulty: SceneDifficulty;
  questionText: string;
  expectedAnswer: string;
  answerType: AnswerType;
  oracleCalculation: string;
  rawModelResponse: string;
  normalizedModelAnswer: string;
  exactMatch: boolean;
  normalizedMatch: boolean;
  numericMatch: boolean | null;
  spatialMatch: boolean | null;
  numericErrorMeters?: number | null;
  toleranceMeters?: number | null;
  isInvalidResponse: boolean;
  isCorrect: boolean;
  errorCategory: ErrorCategory;
  errorExplanation: string;
  modelError?: string | null;
  latencyMs: number;
}

export interface CategoryAccuracyMetric {
  category: QuestionCategory;
  label: string;
  total: number;
  correct: number;
  errors: number;
  accuracy: number;
}

export interface ErrorBreakdownMetric {
  errorCategory: Exclude<ErrorCategory, 'none'>;
  label: string;
  count: number;
}

export interface LatencyStats {
  avgMs: number;
  minMs: number;
  maxMs: number;
  p95Ms: number;
  totalMs: number;
}

export interface EvaluationRunConfig {
  adapterId: string;
  modelId: string;
  maxQuestions: number;
  distanceToleranceMeters: number;
  concurrency: number;
}

export interface ReproducibilityMetadata {
  randomSeed: number;
  sceneConfig: SceneGenerationConfig;
  datasetVersion: string;
  generatorVersion: string;
  questionGenerationVersion: string;
  oracleVersion: string;
  modelIdentifier: string;
  timestamp: string;
  evaluationConfig: EvaluationRunConfig;
}

export interface BenchmarkEvaluationRun {
  runId: string;
  createdAt: string;
  baseSeed: number;
  sceneCount: number;
  adapterId: string;
  adapterName: string;
  modelId: string;
  providerKind: EvaluationProviderKind;
  isSimulated: boolean;
  dataProvenanceBanner: string;
  reproducibility: ReproducibilityMetadata;
  totalQuestions: number;
  verifiedQuestions: number;
  evaluatedResponses: number;
  correctCount: number;
  exactMatchCount: number;
  invalidResponseCount: number;
  invalidResponseRate: number;
  overallAccuracy: number;
  spatialReasoningAccuracy: number;
  objectCountingAccuracy: number;
  distanceEstimationAccuracy: number;
  ambiguityRejectionRate: number;
  invalidQuestionRate: number;
  errorRate: number;
  latencyStats: LatencyStats;
  categoryMetrics: CategoryAccuracyMetric[];
  errorBreakdown: ErrorBreakdownMetric[];
  results: ScoredResponseRecord[];
}

export interface GeneratedDatasetBundle {
  datasetId: string;
  name: string;
  tagline: string;
  version: string;
  datasetVersion: string;
  generatorVersion: string;
  questionGenerationVersion: string;
  oracleVersion: string;
  baseSeed: number;
  sceneCount: number;
  sceneConfig: SceneGenerationConfig;
  reproduceCommand: string;
  provenance: 'DETERMINISTIC_CODE_GENERATED_AND_ORACLE_VERIFIED';
  scenes: WarehouseSceneMetadata[];
  questions: BenchmarkQuestion[];
  rejectedCandidates: RejectedQuestionCandidate[];
  validationSummary: ValidationSummary;
}
