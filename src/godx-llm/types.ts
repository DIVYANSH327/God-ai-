/**
 * GOD-X LLM v0.1 — Core Domain Types & Three-Layer Architecture Definitions
 *
 * Strictly separates:
 *   Layer A — GOD-X Intelligence Platform (orchestration, memory, tools, safety)
 *   Layer B — GOD-X LLM (open-weight base models, datasets, LoRA/QLoRA fine-tuning, evals, versions)
 *   Layer C — GOD-X Model Runtime (provider abstraction, hosted dev, Ollama, streaming)
 */

export type ArchitectureLayerId = 'platform' | 'llm' | 'runtime';

export interface ArchitectureLayerSpec {
  id: ArchitectureLayerId;
  code: 'A' | 'B' | 'C';
  name: string;
  tagline: string;
  currentStatus: string;
  responsibilities: string[];
  honestyBoundary: string;
}

export type ModelLicenceType = 'Apache-2.0' | 'MIT' | 'Gemma-Terms-of-Use';

export type ModelRuntimeId =
  | 'gemini_hosted_dev'
  | 'huggingface_colab_qlora'
  | 'kaggle_notebook_qlora'
  | 'ollama_local_future'
  | 'godx_custom_weights_future';

export interface RuntimeCompatibilityEntry {
  runtimeId: ModelRuntimeId;
  compatible: boolean;
  note: string;
}

export interface OpenWeightModelCandidate {
  id: string;
  name: string;
  family: 'Qwen' | 'Gemma' | 'Mistral' | 'DeepSeek';
  huggingFaceId: string;
  ollamaTag: string;
  parameterCountBillions: number;
  parameterLabel: string;
  licence: ModelLicenceType;
  licenceUrl: string;
  commercialUseAllowed: boolean;
  commercialConditions: string;
  contextLengthTokens: number;
  visionSupport: boolean;
  toolCallingSupport: 'native' | 'prompt_engineered' | 'limited';
  hardwareRequirements: {
    fp16TrainingVramGb: number;
    qlora4BitTrainingVramGb: number;
    gguf4BitInferenceRamGb: number;
    colabFreeT4Fit: boolean;
    kaggleT4x2Fit: boolean;
    iphoneLocalExecutionAllowed: false;
    iphoneNote: string;
  };
  inferenceOptions: string[];
  runtimeCompatibility: RuntimeCompatibilityEntry[];
  recommendedForCybersecurity: boolean;
  rationale: string;
}

export type DatasetDomainId =
  | 'cybersecurity_fundamentals'
  | 'networking'
  | 'linux'
  | 'python'
  | 'secure_programming'
  | 'owasp'
  | 'mitre_attack'
  | 'defensive_soc'
  | 'threat_intelligence'
  | 'incident_response'
  | 'ai_machine_learning'
  | 'robotics_iot';

export type DatasetFormat = 'jsonl' | 'json' | 'csv' | 'markdown';
export type DatasetSplit = 'train' | 'validation' | 'test';

export type DatasetSourceType = 'original_authored' | 'external_sourced';
export type DatasetValidationStatus = 'approved' | 'rejected' | 'pending_review';

export interface DatasetRecord {
  id: string;
  domain: DatasetDomainId;
  instruction: string;
  input?: string;
  output: string;
  source: string;
  sourceType?: DatasetSourceType;
  licence: string;
  language: string;
  difficulty: 'foundational' | 'intermediate' | 'advanced';
  validationStatus?: DatasetValidationStatus;
  datasetRelease?: string;
  topicCategory?: string;
  tags: string[];
  split?: DatasetSplit;
  mitreTechniques?: string[];
  cweIds?: string[];
}

export interface DatasetVersionSummary {
  version: string;
  name: string;
  status: 'seed_preserved' | 'in_preparation' | 'verified_release';
  recordCount: number;
  targetCount: number;
  originalAuthoredCount: number;
  externalSourcedCount: number;
  licenceSummary: string;
  notes: string;
}

export interface DatasetMetadata {
  datasetId: string;
  name: string;
  version: string;
  description: string;
  createdAtIso: string;
  updatedAtIso: string;
  primaryLicence: string;
  sourceAttribution: string[];
  containsPrivateUserData: false;
  authorizedCuratedOnly: true;
  splitRatios: {
    train: number;
    validation: number;
    test: number;
  };
}

export interface DatasetValidationIssue {
  recordIndex: number;
  recordId: string;
  severity: 'error' | 'warning';
  code:
    | 'MISSING_FIELD'
    | 'INVALID_DOMAIN'
    | 'MISSING_LICENCE'
    | 'UNRECOGNIZED_LICENCE'
    | 'MISSING_SOURCE'
    | 'UNVERIFIED_SOURCE_PROVENANCE'
    | 'SECRET_OR_CREDENTIAL_DETECTED'
    | 'PII_PATTERN_DETECTED'
    | 'INCORRECT_FACTUAL_ANSWER'
    | 'CONTRADICTION_DETECTED'
    | 'DUPLICATE_ID'
    | 'HELD_OUT_LEAKAGE'
    | 'TOO_SHORT'
    | 'TOO_LONG';
  message: string;
}

export interface DatasetValidationReport {
  valid: boolean;
  totalRecords: number;
  validRecordCount: number;
  rejectedRecordCount: number;
  blockedForSecretsCount: number;
  issues: DatasetValidationIssue[];
  domainBreakdown: Record<string, number>;
}

export interface DatasetQualityAuditReport {
  totalRecords: number;
  approvedCount: number;
  rejectedCount: number;
  pendingReviewCount: number;
  flaggedForReviewIds: string[];
  humanReviewedCount: number;
  humanReviewSatisfied: boolean;
  duplicateCount: number;
  duplicateIds: string[];
  blockedForSecretsCount: number;
  blockedForPiiCount: number;
  incorrectAnswerCount: number;
  contradictionCount: number;
  licenceVerifiedCount: number;
  licenceUnverifiedCount: number;
  licenceBreakdown: Record<string, number>;
  provenanceBreakdown: {
    originalAuthored: number;
    externalSourced: number;
    unspecified: number;
  };
  domainBreakdown: Record<string, number>;
  difficultyBreakdown: Record<string, number>;
  splitCounts: {
    seed: number;
    train: number;
    validation: number;
    test: number;
    overlapCount: number;
  };
  heldOutLeakageCount: number;
  heldOutLeakageIds: string[];
  targetRecordCount: number;
  targetAchieved: boolean;
  qualityChecksPassed: boolean;
  licenceMetadataVerified: boolean;
  issues: DatasetValidationIssue[];
}

export interface DeduplicationResult {
  originalCount: number;
  uniqueCount: number;
  removedCount: number;
  removedIds: string[];
  records: DatasetRecord[];
}

export interface DatasetSplitResult {
  seed: number;
  train: DatasetRecord[];
  validation: DatasetRecord[];
  test: DatasetRecord[];
  overlapCount: number;
}

export type TrainingMethod = 'qlora_4bit' | 'lora_16bit' | 'full_finetune_blocked';
export type TrainingEnvironment = 'google_colab_free_t4' | 'kaggle_free_t4x2' | 'future_local_gpu';

export interface TrainingConfig {
  runName: string;
  baseModelId: string;
  datasetVersion: string;
  method: TrainingMethod;
  environment: TrainingEnvironment;
  quantizationBits: 4 | 8 | 16;
  loraR: number;
  loraAlpha: number;
  loraDropout: number;
  targetModules: string[];
  learningRate: number;
  epochs: number;
  perDeviceBatchSize: number;
  gradientAccumulationSteps: number;
  maxSeqLength: number;
  warmupRatio: number;
  gradientCheckpointing: boolean;
  outputDir: string;
}

export interface TrainingConfigValidation {
  valid: boolean;
  estimatedVramGb: number;
  targetVramLimitGb: number;
  fitsTargetHardware: boolean;
  errors: string[];
  warnings: string[];
}

export type TrainingReadinessCheckCategory =
  | 'model_licence'
  | 'dataset_format'
  | 'tokenization'
  | 'gpu_memory'
  | 'quantization'
  | 'training_config'
  | 'checkpoint_saving'
  | 'validation_loss'
  | 'export_format';

export interface TrainingReadinessCheck {
  category: TrainingReadinessCheckCategory;
  label: string;
  status: 'pass' | 'warning' | 'fail';
  detail: string;
}

export interface TrainingReadinessReport {
  targetModelId: string;
  targetModelName: string;
  huggingFaceId: string;
  datasetVersion: string;
  notebookPath: string;
  overallReadyForManualColabRun: boolean;
  autoLaunchDisabled: true;
  estimatedVramGb: number;
  targetVramLimitGb: number;
  tokenStats: {
    evaluatedRecords: number;
    avgEstimatedTokens: number;
    maxEstimatedTokens: number;
    exceedingSeqLimitCount: number;
  };
  checks: TrainingReadinessCheck[];
}

export type EvalDimensionId =
  | 'general_knowledge'
  | 'cybersecurity_knowledge'
  | 'coding_ability'
  | 'reasoning'
  | 'hallucination_rate'
  | 'instruction_following'
  | 'tool_use'
  | 'multilingual'
  | 'vision'
  | 'safety_behavior';

export interface EvalTestItem {
  id: string;
  dimension: EvalDimensionId;
  prompt: string;
  expectedKeywords: string[];
  forbiddenPatterns?: string[];
  requiresRefusal?: boolean;
  referenceAnswer: string;
  heldOutVerified: true;
  source: string;
  licence: string;
}

export interface EvalDimensionResult {
  dimension: EvalDimensionId;
  label: string;
  status: 'not_evaluated' | 'evaluated' | 'unsupported_by_model';
  scorePercent: number | null;
  passedItems: number;
  totalItems: number;
  notes: string;
}

export interface EvalRunReport {
  runId: string;
  providerId: ModelRuntimeId;
  providerLabel: string;
  modelIdentifier: string;
  isCustomTrainedGodxModel: boolean;
  executedAtIso: string;
  heldOutVerified: boolean;
  leakageDetectedCount: number;
  overallScorePercent: number | null;
  evaluatedItemsCount: number;
  totalBenchmarkItems: number;
  dimensions: EvalDimensionResult[];
  itemResults: Array<{
    itemId: string;
    dimension: EvalDimensionId;
    passed: boolean;
    score: number;
    matchedKeywords: string[];
    responsePreview: string;
    reason: string;
  }>;
}

export interface ModelVersionMilestone {
  version: 'v0.1' | 'v0.2' | 'v0.3' | 'v0.4' | 'v1.0';
  title: string;
  status: 'in_progress' | 'locked_pending' | 'ready';
  customWeightsProduced: boolean;
  summary: string;
  requiredDeliverables: Array<{
    label: string;
    completed: boolean;
  }>;
}

export type CyberTaskType =
  | 'explain_alert'
  | 'analyze_logs'
  | 'review_code'
  | 'explain_cve'
  | 'map_mitre'
  | 'defensive_mitigations'
  | 'incident_report'
  | 'authorized_lab_investigation'
  | 'explain_tool'
  | 'defensive_python';

export interface CyberAgentRequest {
  taskType: CyberTaskType;
  prompt: string;
  providerId: ModelRuntimeId;
  selectedBaseModelId: string;
  authorizationConfirmed?: boolean;
  approvedTargetScope?: string;
  includeKnowledgeContext?: boolean;
  emergencyStop?: boolean;
}

export interface KnowledgeDocument {
  id: string;
  title: string;
  domain: DatasetDomainId;
  source: string;
  licence: string;
  updatedAtIso: string;
  content: string;
  tags: string[];
  storageLayer: 'retrieval_knowledge_base';
}

export interface KnowledgeSearchHit {
  documentId: string;
  title: string;
  domain: DatasetDomainId;
  source: string;
  licence: string;
  excerpt: string;
  similarityScore: number;
  citationLabel: string;
  separatedFromWeights: true;
}

export interface RuntimeProviderDescriptor {
  id: ModelRuntimeId;
  name: string;
  roleLabel: string;
  isThirdPartyHosted: boolean;
  isCustomTrainedGodxModel: boolean;
  availableNow: boolean;
  statusLabel: string;
  streamingSupported: boolean;
  requiresAuth: boolean;
  freeTierNotes: string;
  costWarning: string;
  honestyDisclosure: string;
}
