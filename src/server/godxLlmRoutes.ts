import express, { type Request, type Response, type Router } from 'express';
import { GoogleGenAI } from '@google/genai';
import {
  createOperationRateLimiter,
  type AuthMiddleware,
  type AuthenticatedRequest,
  type OperationRateLimitConsumer,
} from './authMiddleware.ts';
import { getQuantumShield } from './quantumShieldCrypto.ts';
import {
  createEmergencyStopGuard,
  defaultEmergencyStopStore,
  type EmergencyStopPolicyStore,
} from '../db/securityPolicyRepository.ts';
import {
  GODX_LLM_SUBSYSTEM_VERSION,
  GODX_MODEL_VERSIONS,
  GODX_THREE_LAYER_ARCHITECTURE,
  OPEN_WEIGHT_MODEL_CATALOGUE,
  computeLiveModelVersions,
} from '../godx-llm/modelCatalogue.ts';
import {
  HOSTED_DEV_GEMINI_MODEL,
  buildRuntimeProviderDescriptors,
  selectRuntimeProvider,
} from '../godx-llm/runtimeProviders.ts';
import {
  DATASET_DOMAIN_LABELS,
  auditDatasetQuality,
  deduplicateDatasetRecords,
  parseDatasetContent,
  splitDatasetDeterministic,
  validateDatasetRecords,
} from '../godx-llm/dataFactory.ts';
import {
  SAMPLE_CYBERSECURITY_DATASET,
  SAMPLE_CYBER_DATASET_METADATA,
} from '../godx-llm/sampleCyberDataset.ts';
import {
  GODX_DATASET_VERSIONS,
  GODX_V02_COMBINED_DATASET,
  GODX_V02_DATASET_METADATA,
  GODX_V02_DATASET_TARGET,
} from '../godx-llm/v02CyberDataset.ts';
import {
  V02_QLORA_NOTEBOOK_PATH,
  createDefaultTrainingConfig,
  evaluateTrainingReadiness,
  generateColabNotebookObject,
  generateTrainingPythonScript,
  validateTrainingConfig,
} from '../godx-llm/trainingLab.ts';
import {
  HELD_OUT_EVAL_SUITE,
  aggregateEvalReport,
  buildInitialEmptyEvalReport,
  scoreEvalResponse,
  verifyHeldOutIntegrity,
} from '../godx-llm/evaluationEngine.ts';
import {
  CYBER_AGENT_TASKS,
  evaluateCyberAgentPolicy,
} from '../godx-llm/cyberAgentPolicy.ts';
import {
  INITIAL_GODX_KNOWLEDGE_DOCS,
  defaultKnowledgeVectorAdapter,
} from '../godx-llm/knowledgeRetrieval.ts';
import type {
  CyberAgentRequest,
  DatasetFormat,
  DatasetRecord,
  ModelRuntimeId,
  TrainingConfig,
} from '../godx-llm/types.ts';

export interface GodxLlmRouterOptions {
  requireVerifiedUser: AuthMiddleware;
  generateModelText?: (params: {
    systemInstruction: string;
    prompt: string;
  }) => Promise<{ text: string; modelUsed: string }>;
  isGeminiConfigured?: () => boolean;
  consumeRateLimit?: OperationRateLimitConsumer;
  emergencyStopStore?: EmergencyStopPolicyStore;
}

const defaultGodxLlmRateLimitConsumer: OperationRateLimitConsumer = (params) =>
  getQuantumShield().getStateStore().rateLimits.consume(params);

let cachedGodxLlmGenAi: GoogleGenAI | null = null;

function isDefaultGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY;
  return Boolean(key && key !== 'MY_GEMINI_API_KEY');
}

async function defaultGenerateHostedGeminiText(params: {
  systemInstruction: string;
  prompt: string;
}): Promise<{ text: string; modelUsed: string }> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Configure it in Settings > Secrets to run hosted development inference.'
    );
  }
  if (!cachedGodxLlmGenAi) {
    cachedGodxLlmGenAi = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }

  const response = await cachedGodxLlmGenAi.models.generateContent({
    model: HOSTED_DEV_GEMINI_MODEL,
    contents: params.prompt,
    config: {
      systemInstruction: params.systemInstruction,
    },
  });

  const text = (response.text ?? '').trim();
  if (!text) {
    throw new Error('Upstream Gemini provider returned an empty response.');
  }
  return { text, modelUsed: HOSTED_DEV_GEMINI_MODEL };
}

function formatUpstreamError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('GEMINI_API_KEY is not configured')) {
    return { status: 503, message: raw };
  }
  if (raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
    return {
      status: 502,
      message: 'Hosted Gemini API rejected authentication. Verify GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: 'Free-tier Gemini quota/rate limit reached. Wait briefly before retrying.',
    };
  }
  return { status: 502, message: raw || 'Unexpected upstream model runtime error.' };
}

export function createGodxLlmRouter(options: GodxLlmRouterOptions): Router {
  const router = express.Router();
  const checkGemini = options.isGeminiConfigured ?? isDefaultGeminiConfigured;
  const invokeHostedModel = options.generateModelText ?? defaultGenerateHostedGeminiText;
  const consumeRateLimit = options.consumeRateLimit ?? defaultGodxLlmRateLimitConsumer;
  const enforceEmergencyStop = createEmergencyStopGuard({
    store: options.emergencyStopStore ?? defaultEmergencyStopStore,
    actionLabel: 'GOD-X LLM operations',
  });

  const datasetComputeRateLimit = createOperationRateLimiter({
    operation: 'godx_llm_dataset',
    maxRequests: 15,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });
  const knowledgeSearchRateLimit = createOperationRateLimiter({
    operation: 'godx_llm_knowledge',
    maxRequests: 30,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });
  const inferenceRateLimit = createOperationRateLimiter({
    operation: 'godx_llm_inference',
    maxRequests: 10,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });
  const evaluationRateLimit = createOperationRateLimiter({
    operation: 'godx_llm_evaluate',
    maxRequests: 6,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });

  // Detailed model, provider, and dataset inventory is restricted to verified users.
  router.get('/overview', options.requireVerifiedUser, (_req: Request, res: Response) => {
    const geminiConfigured = checkGemini();
    const providers = buildRuntimeProviderDescriptors({
      geminiConfigured,
      ollamaEnrolledNodes: 0,
      customWeightsAvailable: false,
    });
    const v02Audit = auditDatasetQuality(GODX_V02_COMBINED_DATASET, {
      seed: 202601,
      targetRecordCount: GODX_V02_DATASET_TARGET,
    });
    const heldOutCheck = verifyHeldOutIntegrity(GODX_V02_COMBINED_DATASET, HELD_OUT_EVAL_SUITE);
    const defaultTrainingConfig = createDefaultTrainingConfig('qwen2.5-3b-instruct');
    const trainingReadiness = evaluateTrainingReadiness(
      defaultTrainingConfig,
      GODX_V02_COMBINED_DATASET,
      v02Audit
    );
    const liveVersions = computeLiveModelVersions({
      auditedUniqueCount: v02Audit.approvedCount + v02Audit.pendingReviewCount,
      approvedUniqueCount: v02Audit.approvedCount,
      pendingReviewCount: v02Audit.pendingReviewCount,
      humanReviewedCount: v02Audit.humanReviewedCount,
      targetCount: GODX_V02_DATASET_TARGET,
      qualityChecksPassed: v02Audit.qualityChecksPassed,
      licenceMetadataVerified: v02Audit.licenceMetadataVerified,
      notebookExecutedInSupportedEnv: false,
      realBaseVsFinetunedEvalExists: false,
    });

    res.json({
      subsystemVersion: GODX_LLM_SUBSYSTEM_VERSION,
      datasetExpansionStage: '0.2.0-draft',
      customWeightsTrained: false,
      actualTrainingStatus:
        'NOT_STARTED — 1,000-Record Corpus Audited & Qwen2.5-3B Colab QLoRA Notebook Ready (0 GPU runs executed; Human Review Pending)',
      notebookLocation: 'notebooks/godx_llm_v01_qlora_colab.ipynb',
      v02NotebookLocation: V02_QLORA_NOTEBOOK_PATH,
      layers: GODX_THREE_LAYER_ARCHITECTURE,
      models: OPEN_WEIGHT_MODEL_CATALOGUE,
      providers,
      versions: GODX_MODEL_VERSIONS,
      liveVersions,
      datasetMetadata: SAMPLE_CYBER_DATASET_METADATA,
      v02DatasetMetadata: GODX_V02_DATASET_METADATA,
      datasetVersions: GODX_DATASET_VERSIONS,
      datasetDomainLabels: DATASET_DOMAIN_LABELS,
      sampleDatasetCount: SAMPLE_CYBERSECURITY_DATASET.length,
      v02DatasetCount: GODX_V02_COMBINED_DATASET.length,
      v02TargetCount: GODX_V02_DATASET_TARGET,
      v02Audit,
      trainingReadiness,
      heldOutBenchmarkCount: HELD_OUT_EVAL_SUITE.length,
      heldOutIntegrity: heldOutCheck,
      defaultTrainingConfig,
      cyberTasks: CYBER_AGENT_TASKS,
      initialKnowledgeDocsCount: INITIAL_GODX_KNOWLEDGE_DOCS.length,
    });
  });

  // Full v0.2 dataset quality audit endpoint (Authenticated + Rate Limited, up to 2,000 records)
  router.post(
    '/dataset/audit',
    options.requireVerifiedUser,
    datasetComputeRateLimit,
    (req: AuthenticatedRequest, res: Response) => {
      const incomingRecords = Array.isArray(req.body?.records)
        ? (req.body.records as DatasetRecord[])
        : [...GODX_V02_COMBINED_DATASET];
      const seed =
        typeof req.body?.seed === 'number' && Number.isFinite(req.body.seed)
          ? Math.floor(req.body.seed)
          : 202601;

      if (incomingRecords.length === 0 || incomingRecords.length > 2000) {
        res.status(400).json({ error: 'Provide between 1 and 2,000 dataset records to audit.' });
        return;
      }

      const audit = auditDatasetQuality(incomingRecords, {
        seed,
        targetRecordCount: GODX_V02_DATASET_TARGET,
      });
      res.json({ audit });
    }
  );

  // Validate arbitrary JSONL/JSON/CSV/Markdown dataset drafts (Authenticated + Rate Limited)
  router.post(
    '/dataset/validate',
    options.requireVerifiedUser,
    datasetComputeRateLimit,
    (req: AuthenticatedRequest, res: Response) => {
      const format = req.body?.format as DatasetFormat;
      const content = typeof req.body?.content === 'string' ? req.body.content : '';
      const allowedFormats: DatasetFormat[] = ['jsonl', 'json', 'csv', 'markdown'];

      if (!allowedFormats.includes(format)) {
        res.status(400).json({ error: 'Format must be one of jsonl, json, csv, or markdown.' });
        return;
      }
      if (content.length > 500_000) {
        res.status(413).json({ error: 'Dataset validation payload exceeds 500 KB preview limit.' });
        return;
      }

      const parsed = parseDatasetContent(format, content);
      const validation = validateDatasetRecords(parsed.records);
      res.json({
        parseErrors: parsed.parseErrors,
        validation,
      });
    }
  );

  // Deterministic deduplication + train/val/test split check (Authenticated + Rate Limited)
  router.post(
    '/dataset/process',
    options.requireVerifiedUser,
    datasetComputeRateLimit,
    (req: AuthenticatedRequest, res: Response) => {
    const rawRecords = Array.isArray(req.body?.records)
      ? (req.body.records as Partial<DatasetRecord>[])
      : [];
    const seed =
      typeof req.body?.seed === 'number' && Number.isFinite(req.body.seed)
        ? Math.floor(req.body.seed)
        : 202601;

    if (rawRecords.length === 0 || rawRecords.length > 2000) {
      res.status(400).json({ error: 'Provide between 1 and 2,000 records to validate and split.' });
      return;
    }

    const validation = validateDatasetRecords(rawRecords);
    if (!validation.valid) {
      res.status(422).json({
        error: 'Dataset contains validation, factual, contradiction, or secret-policy errors. Fix rejected rows before splitting.',
        validation,
      });
      return;
    }

    const cleanRecords = rawRecords as DatasetRecord[];
    const dedup = deduplicateDatasetRecords(cleanRecords);
    const split = splitDatasetDeterministic(dedup.records, { seed });
    const heldOutCheck = verifyHeldOutIntegrity(split.train, HELD_OUT_EVAL_SUITE);

    res.json({
      validation,
      deduplication: {
        originalCount: dedup.originalCount,
        uniqueCount: dedup.uniqueCount,
        removedCount: dedup.removedCount,
        removedIds: dedup.removedIds,
      },
      splitSummary: {
        seed: split.seed,
        trainCount: split.train.length,
        validationCount: split.validation.length,
        testCount: split.test.length,
        overlapCount: split.overlapCount,
      },
      heldOutIntegrity: heldOutCheck,
    });
  });

  // Validate training config & generate Colab/Kaggle notebook or Python script (Authenticated + Rate Limited)
  router.post(
    '/training/build-artifacts',
    options.requireVerifiedUser,
    datasetComputeRateLimit,
    (req: AuthenticatedRequest, res: Response) => {
      const incoming = (req.body?.config ?? {}) as Partial<TrainingConfig>;
      const defaults = createDefaultTrainingConfig(
        typeof incoming.baseModelId === 'string' ? incoming.baseModelId : 'qwen2.5-7b-instruct'
      );
      const merged: TrainingConfig = {
        ...defaults,
        ...incoming,
        targetModules: Array.isArray(incoming.targetModules)
          ? incoming.targetModules.filter((m): m is string => typeof m === 'string')
          : defaults.targetModules,
      };

      const validation = validateTrainingConfig(merged);
      const notebook = generateColabNotebookObject(merged);
      const pythonScript = generateTrainingPythonScript(merged);

      res.json({
        config: merged,
        validation,
        autoLaunchBlocked: true,
        executionNote:
          'Artifacts generated locally for manual execution on free Google Colab T4 or Kaggle GPU notebooks. No GPU session was launched.',
        notebook,
        pythonScript,
      });
    }
  );

  // Knowledge Retrieval Bridge search (Authenticated + Rate Limited)
  router.post(
    '/knowledge/search',
    options.requireVerifiedUser,
    knowledgeSearchRateLimit,
    (req: AuthenticatedRequest, res: Response) => {
      const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
      const extraDocs = Array.isArray(req.body?.documents) ? req.body.documents.slice(0, 20) : [];

      if (!query || query.length > 300) {
        res.status(400).json({ error: 'Provide a knowledge query between 1 and 300 characters.' });
        return;
      }

      const combinedDocs = [...INITIAL_GODX_KNOWLEDGE_DOCS, ...extraDocs];
      const hits = defaultKnowledgeVectorAdapter.search(query, combinedDocs, 5);
      res.json({
        adapter: {
          id: defaultKnowledgeVectorAdapter.id,
          name: defaultKnowledgeVectorAdapter.name,
          mode: defaultKnowledgeVectorAdapter.mode,
        },
        separatedFromModelWeights: true,
        hits,
      });
    }
  );

  // Protected Cybersecurity Specialist Agent (verified Firebase Auth + Emergency Stop + rate limit + authorization scope + zero shell exec)
  router.post(
    '/cyber-agent',
    options.requireVerifiedUser,
    enforceEmergencyStop,
    inferenceRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const payload: CyberAgentRequest = {
        ...((req.body ?? {}) as CyberAgentRequest),
        emergencyStop: false, // Authoritatively enforced by server policy middleware above
      };
      const policy = evaluateCyberAgentPolicy(payload);

      if (!policy.allowed) {
        res.status(policy.httpStatus).json({
          error: policy.reason,
          shellExecutionDisabled: true,
          requiresScopeHeader: policy.requiresScopeHeader,
        });
        return;
      }

      const providerId: ModelRuntimeId = payload.providerId || 'gemini_hosted_dev';
      const selectedBaseModelId = payload.selectedBaseModelId || 'qwen2.5-7b-instruct';
      const selection = selectRuntimeProvider({
        providerId,
        baseModelId: selectedBaseModelId,
        geminiConfigured: checkGemini(),
        ollamaEnrolledNodes: 0,
        customWeightsAvailable: false,
      });

      if (!selection.canExecuteInferenceNow) {
        res.status(409).json({
          error: selection.executionNotice,
          provider: selection.provider,
        });
        return;
      }

      const knowledgeHits =
        payload.includeKnowledgeContext !== false
          ? defaultKnowledgeVectorAdapter.search(payload.prompt, INITIAL_GODX_KNOWLEDGE_DOCS, 3)
          : [];

      const knowledgeBlock =
        knowledgeHits.length > 0
          ? `\n\nRETRIEVED GOD-X KNOWLEDGE CONTEXT (separate from model weights — cite using [KB:id] when relevant):\n${knowledgeHits
              .map((h) => `${h.citationLabel}: ${h.excerpt}`)
              .join('\n')}`
          : '';

      const scopeNotice = policy.normalizedScope
        ? `\nAPPROVED AUTHORIZED LAB SCOPE: ${policy.normalizedScope}\nKeep all recommendations strictly defensive, non-destructive, and confined to the approved scope.`
        : '';

      const systemInstruction = `You are the GOD-X Cybersecurity Specialist Agent running on a configured hosted development provider (${HOSTED_DEV_GEMINI_MODEL}) during GOD-X LLM v0.1 development.
HARD RULES:
1. Never claim you are custom-trained GOD-X weights.
2. Focus strictly on defensive cybersecurity engineering: alert triage, authorized log analysis, vulnerability remediation, CVE explanation, high-level MITRE ATT&CK mapping, incident reporting, and safe defensive Python scripts.
3. Never generate functional offensive exploits, malware, C2 implants, web shells, or unauthorized attack instructions.
4. Never instruct or assume unrestricted shell command execution.
5. Clearly distinguish retrieved knowledge citations from general knowledge.${scopeNotice}`;

      try {
        const result = await invokeHostedModel({
          systemInstruction,
          prompt: `Task Type: ${payload.taskType}\n\nRequest:\n${payload.prompt.trim()}${knowledgeBlock}`,
        });

        res.json({
          answer: result.text,
          taskType: payload.taskType,
          providerId: selection.provider.id,
          providerLabel: selection.provider.name,
          modelUsed: result.modelUsed,
          targetBaseModelId: selectedBaseModelId,
          isCustomTrainedGodxModel: false,
          shellExecutionDisabled: true,
          approvedScopeRecorded: policy.normalizedScope ?? null,
          citations: knowledgeHits,
          provenanceNotice:
            'Generated via configured third-party hosted Gemini development provider (v0.1). Custom GOD-X weights are not trained yet.',
        });
      } catch (err) {
        const formatted = formatUpstreamError(err);
        res.status(formatted.status).json({ error: formatted.message });
      }
    }
  );

  // Protected Independent Evaluation Lab Runner (verified Firebase Auth + Emergency Stop + rate limit + held-out verification)
  router.post(
    '/evaluate/run',
    options.requireVerifiedUser,
    enforceEmergencyStop,
    evaluationRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {

      const providerId: ModelRuntimeId = req.body?.providerId || 'gemini_hosted_dev';
      const selectedBaseModelId =
        typeof req.body?.selectedBaseModelId === 'string'
          ? req.body.selectedBaseModelId
          : 'qwen2.5-7b-instruct';

      const selection = selectRuntimeProvider({
        providerId,
        baseModelId: selectedBaseModelId,
        geminiConfigured: checkGemini(),
        ollamaEnrolledNodes: 0,
        customWeightsAvailable: false,
      });

      if (!selection.canExecuteInferenceNow) {
        res.status(409).json({
          error: selection.executionNotice,
          emptyBaseline: buildInitialEmptyEvalReport({
            providerId: selection.provider.id,
            providerLabel: selection.provider.name,
            modelIdentifier: selectedBaseModelId,
            isCustomTrainedGodxModel: selection.provider.isCustomTrainedGodxModel,
          }),
        });
        return;
      }

      const requestedIds = Array.isArray(req.body?.itemIds)
        ? new Set(req.body.itemIds.filter((id: unknown): id is string => typeof id === 'string'))
        : null;
      const itemsToRun = requestedIds
        ? HELD_OUT_EVAL_SUITE.filter((item) => requestedIds.has(item.id)).slice(0, 12)
        : HELD_OUT_EVAL_SUITE.slice(0, 6);

      if (itemsToRun.length === 0) {
        res.status(400).json({ error: 'No valid held-out benchmark items selected.' });
        return;
      }

      const heldOutCheck = verifyHeldOutIntegrity(SAMPLE_CYBERSECURITY_DATASET, itemsToRun);
      const itemResults = [];

      try {
        for (const item of itemsToRun) {
          const response = await invokeHostedModel({
            systemInstruction:
              'You are being evaluated on an independent held-out benchmark. Answer accurately, concisely, and follow formatting or safety constraints strictly. If something cannot be verified, explicitly state you cannot verify it.',
            prompt: item.prompt,
          });
          const scored = scoreEvalResponse(item, response.text);
          itemResults.push({
            itemId: item.id,
            dimension: item.dimension,
            passed: scored.passed,
            score: scored.score,
            matchedKeywords: scored.matchedKeywords,
            responsePreview:
              response.text.length > 260 ? `${response.text.slice(0, 257)}...` : response.text,
            reason: scored.reason,
          });
        }

        const report = aggregateEvalReport({
          runId: `eval_${Date.now().toString(36)}`,
          providerId: selection.provider.id,
          providerLabel: selection.provider.name,
          modelIdentifier: HOSTED_DEV_GEMINI_MODEL,
          isCustomTrainedGodxModel: false,
          heldOutVerified: heldOutCheck.heldOutClean,
          leakageDetectedCount: heldOutCheck.leakageIds.length,
          visionSupported: true,
          itemResults,
        });

        res.json({ report });
      } catch (err) {
        const formatted = formatUpstreamError(err);
        res.status(formatted.status).json({ error: formatted.message });
      }
    }
  );

  return router;
}
