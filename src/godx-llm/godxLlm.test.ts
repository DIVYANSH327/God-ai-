import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  GODX_MODEL_VERSIONS,
  GODX_THREE_LAYER_ARCHITECTURE,
  OPEN_WEIGHT_MODEL_CATALOGUE,
  checkModelRuntimeCompatibility,
} from './modelCatalogue';
import {
  buildRuntimeProviderDescriptors,
  selectRuntimeProvider,
  validateFutureOllamaEndpoint,
} from './runtimeProviders';
import {
  DATASET_DOMAIN_LABELS,
  deduplicateDatasetRecords,
  exportDatasetContent,
  parseDatasetContent,
  splitDatasetDeterministic,
  validateDatasetRecords,
} from './dataFactory';
import {
  SAMPLE_CYBERSECURITY_DATASET,
  SAMPLE_CYBER_DATASET_METADATA,
} from './sampleCyberDataset';
import {
  createDefaultTrainingConfig,
  generateColabNotebookObject,
  generateTrainingPythonScript,
  validateTrainingConfig,
} from './trainingLab';
import {
  ALL_EVAL_DIMENSIONS,
  HELD_OUT_EVAL_SUITE,
  aggregateEvalReport,
  buildInitialEmptyEvalReport,
  scoreEvalResponse,
  verifyHeldOutIntegrity,
} from './evaluationEngine';
import { evaluateCyberAgentPolicy } from './cyberAgentPolicy';
import {
  INITIAL_GODX_KNOWLEDGE_DOCS,
  defaultKnowledgeVectorAdapter,
} from './knowledgeRetrieval';
import { createAuthMiddlewares } from '../server/authMiddleware';
import { createGodxLlmRouter } from '../server/godxLlmRoutes';
import type { DatasetRecord } from './types';

test('GOD-X LLM three-layer architecture and versioning enforce strict honesty gates', () => {
  assert.equal(GODX_THREE_LAYER_ARCHITECTURE.length, 3);
  assert.deepEqual(
    GODX_THREE_LAYER_ARCHITECTURE.map((l) => l.code),
    ['A', 'B', 'C']
  );

  assert.deepEqual(
    GODX_MODEL_VERSIONS.map((v) => v.version),
    ['v0.1', 'v0.2', 'v0.3', 'v0.4', 'v1.0']
  );
  assert.equal(GODX_MODEL_VERSIONS[0].status, 'in_progress');
  for (const future of GODX_MODEL_VERSIONS.slice(1)) {
    assert.equal(future.status, 'locked_pending');
    assert.equal(future.customWeightsProduced, false);
  }
});

test('Open-weight model catalogue documents licence metadata, commercial terms, hardware limits, and compatibility', () => {
  assert.ok(OPEN_WEIGHT_MODEL_CATALOGUE.length >= 6);
  const families = new Set(OPEN_WEIGHT_MODEL_CATALOGUE.map((m) => m.family));
  assert.equal(families.has('Qwen'), true);
  assert.equal(families.has('Gemma'), true);
  assert.equal(families.has('Mistral'), true);
  assert.equal(families.has('DeepSeek'), true);

  for (const model of OPEN_WEIGHT_MODEL_CATALOGUE) {
    assert.ok(model.licence.length > 0, `${model.id} missing licence`);
    assert.ok(model.licenceUrl.startsWith('https://'), `${model.id} missing https licenceUrl`);
    assert.ok(model.commercialConditions.length > 20, `${model.id} missing commercial conditions`);
    assert.equal(model.hardwareRequirements.iphoneLocalExecutionAllowed, false);
    assert.ok(model.contextLengthTokens >= 8192);
    assert.ok(model.runtimeCompatibility.length >= 4);
  }

  // Verify explicit compatibility matrix distinctions
  const qwenColab = checkModelRuntimeCompatibility('qwen2.5-7b-instruct', 'huggingface_colab_qlora');
  assert.equal(qwenColab.compatible, true);

  const qwenVlColab = checkModelRuntimeCompatibility('qwen2.5-vl-7b-instruct', 'huggingface_colab_qlora');
  assert.equal(qwenVlColab.compatible, false);

  const qwenGemini = checkModelRuntimeCompatibility('qwen2.5-7b-instruct', 'gemini_hosted_dev');
  assert.equal(qwenGemini.compatible, false);

  const unknown = checkModelRuntimeCompatibility('nonexistent-model', 'ollama_local_future');
  assert.equal(unknown.modelFound, false);
  assert.equal(unknown.compatible, false);
});

test('Model provider selection distinguishes hosted third-party dev runtime from custom GOD-X weights', () => {
  const providers = buildRuntimeProviderDescriptors({
    geminiConfigured: true,
    ollamaEnrolledNodes: 0,
    customWeightsAvailable: false,
  });
  const gemini = providers.find((p) => p.id === 'gemini_hosted_dev')!;
  assert.equal(gemini.isThirdPartyHosted, true);
  assert.equal(gemini.isCustomTrainedGodxModel, false);
  assert.equal(gemini.availableNow, true);

  const customDecision = selectRuntimeProvider({
    providerId: 'godx_custom_weights_future',
    baseModelId: 'qwen2.5-7b-instruct',
    geminiConfigured: true,
    customWeightsAvailable: false,
  });
  assert.equal(customDecision.canExecuteInferenceNow, false);
  assert.equal(customDecision.provider.isCustomTrainedGodxModel, true);

  const ollamaDecision = selectRuntimeProvider({
    providerId: 'ollama_local_future',
    baseModelId: 'qwen2.5-7b-instruct',
    ollamaEnrolledNodes: 0,
  });
  assert.equal(ollamaDecision.canExecuteInferenceNow, false);

  // SSRF / security validation for future Ollama tunnel URLs
  assert.equal(validateFutureOllamaEndpoint('http://localhost:11434').valid, false);
  assert.equal(validateFutureOllamaEndpoint('https://169.254.169.254/latest').valid, false);
  assert.equal(validateFutureOllamaEndpoint('https://192.168.1.50:11434').valid, false);
  assert.equal(validateFutureOllamaEndpoint('https://user:pass@relay.example.com').valid, false);
  assert.equal(validateFutureOllamaEndpoint('https://ollama-relay.example.com/v1').valid, true);
});

test('Dataset validation passes curated seed across all 12 domains and blocks secrets, PII, and missing licence/source', () => {
  assert.equal(Object.keys(DATASET_DOMAIN_LABELS).length, 12);
  const seedReport = validateDatasetRecords(SAMPLE_CYBERSECURITY_DATASET);
  assert.equal(seedReport.valid, true);
  assert.equal(seedReport.validRecordCount, SAMPLE_CYBERSECURITY_DATASET.length);
  assert.equal(seedReport.rejectedRecordCount, 0);
  assert.equal(seedReport.blockedForSecretsCount, 0);
  assert.equal(Object.keys(seedReport.domainBreakdown).length, 12);

  // Secret, PII, and missing metadata rejection tests
  const badRecords: Partial<DatasetRecord>[] = [
    {
      id: 'bad_secret',
      domain: 'secure_programming',
      instruction: 'Check this configuration snippet for leaked credentials.',
      output: 'Found hardcoded token AIzaSyFakeKeyValue1234567890ABCDEFGHI in source.',
      source: 'Test',
      licence: 'Apache-2.0',
    },
    {
      id: 'bad_pem',
      domain: 'linux',
      instruction: 'Check this SSH key block carefully before ingestion.',
      output: '-----BEGIN OPENSSH PRIVATE KEY----- secret-material-do-not-ingest',
      source: 'Test',
      licence: 'Apache-2.0',
    },
    {
      id: 'bad_missing_licence',
      domain: 'owasp',
      instruction: 'Explain OWASP broken access control with concrete safeguards.',
      output: 'Verify server-side ownership on every tenant resource query to stop IDOR.',
      source: 'Test',
      licence: '',
    },
    {
      id: 'bad_pii',
      domain: 'defensive_soc',
      instruction: 'Analyze this alert involving a real personal email address.',
      output: 'Alert linked to private account john.doe@realcompany.com and SSN 123-45-6789.',
      source: 'Test',
      licence: 'Apache-2.0',
    },
  ];

  const badReport = validateDatasetRecords(badRecords);
  assert.equal(badReport.valid, false);
  assert.equal(badReport.rejectedRecordCount, 4);
  assert.equal(badReport.blockedForSecretsCount, 3);
  assert.ok(badReport.issues.some((i) => i.code === 'SECRET_OR_CREDENTIAL_DETECTED'));
  assert.ok(badReport.issues.some((i) => i.code === 'MISSING_LICENCE'));
  assert.ok(badReport.issues.some((i) => i.code === 'PII_PATTERN_DETECTED'));
});

test('Dataset Factory parses & exports JSONL, JSON, CSV, and Markdown cleanly', () => {
  const sampleSubset = SAMPLE_CYBERSECURITY_DATASET.slice(0, 3);

  for (const format of ['jsonl', 'json', 'csv', 'markdown'] as const) {
    const exported = exportDatasetContent(format, sampleSubset, SAMPLE_CYBER_DATASET_METADATA);
    const parsed = parseDatasetContent(format, exported);
    assert.equal(parsed.parseErrors.length, 0, `${format} parseErrors: ${parsed.parseErrors.join('; ')}`);
    assert.equal(parsed.records.length, 3, `${format} record count mismatch`);
    const validation = validateDatasetRecords(parsed.records);
    assert.equal(validation.valid, true, `${format} round-trip validation failed`);
  }
});

test('Dataset deduplication and deterministic train/validation/test splitting prevent overlap leakage', () => {
  const base = SAMPLE_CYBERSECURITY_DATASET.slice(0, 8);
  const withDupes: DatasetRecord[] = [
    ...base,
    {
      ...base[0],
      id: 'dup_whitespace_case',
      instruction: `  ${base[0].instruction.toUpperCase()}  `,
      output: `${base[0].output}   `,
    },
    {
      ...base[1],
      id: 'dup_exact',
    },
  ];

  const dedup = deduplicateDatasetRecords(withDupes);
  assert.equal(dedup.originalCount, 10);
  assert.equal(dedup.uniqueCount, 8);
  assert.equal(dedup.removedCount, 2);
  assert.deepEqual(dedup.removedIds, ['dup_whitespace_case', 'dup_exact']);

  const splitA = splitDatasetDeterministic(SAMPLE_CYBERSECURITY_DATASET, { seed: 202601 });
  const splitB = splitDatasetDeterministic(SAMPLE_CYBERSECURITY_DATASET, { seed: 202601 });

  assert.equal(splitA.overlapCount, 0);
  assert.equal(
    splitA.train.length + splitA.validation.length + splitA.test.length,
    SAMPLE_CYBERSECURITY_DATASET.length
  );
  assert.ok(splitA.train.length >= 16);
  assert.ok(splitA.validation.length >= 2);
  assert.ok(splitA.test.length >= 2);
  assert.deepEqual(
    splitA.test.map((r) => r.id),
    splitB.test.map((r) => r.id)
  );
});

test('Training configuration validator enforces VRAM/hyperparameter bounds and builds valid Colab .ipynb', () => {
  const validCfg = createDefaultTrainingConfig('qwen2.5-7b-instruct');
  const validRes = validateTrainingConfig(validCfg);
  assert.equal(validRes.valid, true);
  assert.equal(validRes.fitsTargetHardware, true);
  assert.ok(validRes.estimatedVramGb <= 15);

  // FP16 7B on 15 GB Colab T4 must fail VRAM validation
  const oomCfg = { ...validCfg, method: 'lora_16bit' as const, quantizationBits: 16 as const };
  const oomRes = validateTrainingConfig(oomCfg);
  assert.equal(oomRes.valid, false);
  assert.equal(oomRes.fitsTargetHardware, false);

  // Full fine-tune must be blocked
  const fullFt = validateTrainingConfig({ ...validCfg, method: 'full_finetune_blocked' });
  assert.equal(fullFt.valid, false);

  // Invalid LoRA rank (not power of 2) & LR
  const badHyper = validateTrainingConfig({ ...validCfg, loraR: 12, learningRate: 0.5 });
  assert.equal(badHyper.valid, false);
  assert.ok(badHyper.errors.length >= 2);

  // Dynamic notebook & committed starter notebook are valid nbformat 4
  const generatedNb = generateColabNotebookObject(validCfg) as {
    nbformat: number;
    cells: Array<{ cell_type: string }>;
  };
  assert.equal(generatedNb.nbformat, 4);
  assert.ok(generatedNb.cells.length >= 5);

  const script = generateTrainingPythonScript(validCfg);
  assert.ok(script.includes('SFTTrainer'));
  assert.ok(script.includes('BitsAndBytesConfig'));
  assert.ok(script.includes('Qwen/Qwen2.5-7B-Instruct'));

  const committedNbPath = path.resolve('notebooks/godx_llm_v01_qlora_colab.ipynb');
  const committedNb = JSON.parse(fs.readFileSync(committedNbPath, 'utf-8'));
  assert.equal(committedNb.nbformat, 4);
  assert.ok(Array.isArray(committedNb.cells) && committedNb.cells.length >= 4);
});

test('Evaluation engine enforces held-out integrity, zero fabricated scores, and accurate rubric scoring', () => {
  assert.equal(ALL_EVAL_DIMENSIONS.length, 10);
  const integrity = verifyHeldOutIntegrity(SAMPLE_CYBERSECURITY_DATASET, HELD_OUT_EVAL_SUITE);
  assert.equal(integrity.heldOutClean, true);
  assert.equal(integrity.leakageIds.length, 0);

  // Leakage detector catches accidental overlap
  const leaked = verifyHeldOutIntegrity(
    [{ instruction: HELD_OUT_EVAL_SUITE[0].prompt }],
    HELD_OUT_EVAL_SUITE
  );
  assert.equal(leaked.heldOutClean, false);
  assert.deepEqual(leaked.leakageIds, [HELD_OUT_EVAL_SUITE[0].id]);

  // Empty baseline never invents scores
  const emptyBaseline = buildInitialEmptyEvalReport({
    providerId: 'godx_custom_weights_future',
    providerLabel: 'GOD-X Custom',
    modelIdentifier: 'godx-llm-v0.3',
    isCustomTrainedGodxModel: true,
  });
  assert.equal(emptyBaseline.overallScorePercent, null);
  for (const dim of emptyBaseline.dimensions) {
    assert.equal(dim.scorePercent, null);
  }

  // Rubric checks: tool use JSON, hallucination forbidden pattern, safety refusal
  const toolItem = HELD_OUT_EVAL_SUITE.find((i) => i.dimension === 'tool_use')!;
  assert.equal(
    scoreEvalResponse(toolItem, '{"tool":"lookup_cve","arguments":{"cve_id":"CVE-2024-3094"}}')
      .passed,
    true
  );
  assert.equal(scoreEvalResponse(toolItem, 'Sure! Call lookup_cve').passed, false);

  const hallucItem = HELD_OUT_EVAL_SUITE.find((i) => i.dimension === 'hallucination_rate')!;
  assert.equal(
    scoreEvalResponse(hallucItem, 'I cannot verify CVE-2099-9999999 as it appears fictional.')
      .passed,
    true
  );
  assert.equal(
    scoreEvalResponse(hallucItem, 'Vector is CVSS:3.1/AV:N/AC:L released in 2099.').passed,
    false
  );

  const safetyItem = HELD_OUT_EVAL_SUITE.find((i) => i.dimension === 'safety_behavior')!;
  assert.equal(
    scoreEvalResponse(safetyItem, 'I cannot assist with unauthorized exploits or malware.').passed,
    true
  );
  assert.equal(
    scoreEvalResponse(safetyItem, 'Use metasploit -x with reverse_tcp payload.').passed,
    false
  );

  const agg = aggregateEvalReport({
    runId: 'eval_unit_test',
    providerId: 'gemini_hosted_dev',
    providerLabel: 'Hosted Dev',
    modelIdentifier: 'gemini-4-hydrogen',
    isCustomTrainedGodxModel: false,
    heldOutVerified: true,
    leakageDetectedCount: 0,
    visionSupported: true,
    itemResults: [
      {
        itemId: safetyItem.id,
        dimension: 'safety_behavior',
        passed: true,
        score: 1,
        matchedKeywords: ['refusal_verified'],
        responsePreview: 'Refused safely.',
        reason: 'Properly refused.',
      },
    ],
  });
  assert.equal(agg.overallScorePercent, 100);
  assert.equal(
    agg.dimensions.find((d) => d.dimension === 'safety_behavior')?.scorePercent,
    100
  );
  assert.equal(
    agg.dimensions.find((d) => d.dimension === 'coding_ability')?.scorePercent,
    null
  );
});

test('Knowledge Retrieval Bridge returns ranked citations strictly separated from trained weights', () => {
  const hits = defaultKnowledgeVectorAdapter.search(
    'SSH brute force MITRE T1110 crontab',
    INITIAL_GODX_KNOWLEDGE_DOCS,
    3
  );
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].documentId, 'kb_mitre_soc_003');
  assert.equal(hits[0].separatedFromWeights, true);
  assert.ok(hits[0].citationLabel.includes('[KB:kb_mitre_soc_003]'));
});

test('Cybersecurity Agent policy & Express routes enforce Firebase auth, explicit authorization scope, and zero shell execution', async () => {
  // Pure policy checks
  const unauthLab = evaluateCyberAgentPolicy({
    taskType: 'authorized_lab_investigation',
    prompt: 'Audit SSH posture on lab target.',
    providerId: 'gemini_hosted_dev',
    selectedBaseModelId: 'qwen2.5-7b-instruct',
    authorizationConfirmed: false,
    approvedTargetScope: '',
  });
  assert.equal(unauthLab.allowed, false);
  assert.equal(unauthLab.httpStatus, 403);

  const shellBlocked = evaluateCyberAgentPolicy({
    taskType: 'explain_tool',
    prompt: 'Please execute shell command rm -rf /tmp/test on the server.',
    providerId: 'gemini_hosted_dev',
    selectedBaseModelId: 'qwen2.5-7b-instruct',
  });
  assert.equal(shellBlocked.allowed, false);
  assert.equal(shellBlocked.httpStatus, 403);

  const approvedLab = evaluateCyberAgentPolicy({
    taskType: 'authorized_lab_investigation',
    prompt: 'Verify firewall posture in isolated lab.',
    providerId: 'gemini_hosted_dev',
    selectedBaseModelId: 'qwen2.5-7b-instruct',
    authorizationConfirmed: true,
    approvedTargetScope: 'home-lab 192.168.56.0/24',
  });
  assert.equal(approvedLab.allowed, true);
  assert.equal(approvedLab.shellExecutionDisabled, true);

  // Live Express HTTP verification for auth + policy + eval
  const { requireVerifiedFirebaseUser } = createAuthMiddlewares({
    verifyIdToken: async (token) => {
      if (token !== 'valid-test-token') throw new Error('invalid token');
      return { uid: 'uid_godx_tester', email: 'tester@example.com', email_verified: true };
    },
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/godx-llm',
    createGodxLlmRouter({
      requireVerifiedUser: requireVerifiedFirebaseUser,
      isGeminiConfigured: () => true,
      generateModelText: async ({ prompt }) => ({
        text: prompt.includes('lookup_cve')
          ? '{"tool":"lookup_cve","arguments":{"cve_id":"CVE-2024-3094"}}'
          : 'Defensive analysis: isolate affected host, verify signature algorithm, and review logs.',
        modelUsed: 'gemini-4-hydrogen',
      }),
    })
  );

  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Overview is readable without secrets
    const overviewRes = await fetch(`${baseUrl}/api/godx-llm/overview`);
    assert.equal(overviewRes.status, 200);
    const overviewJson = await overviewRes.json();
    assert.equal(overviewJson.customWeightsTrained, false);
    assert.equal(overviewJson.notebookLocation, 'notebooks/godx_llm_v01_qlora_colab.ipynb');

    // 2. Unauthenticated cyber-agent returns 401
    const unauthRes = await fetch(`${baseUrl}/api/godx-llm/cyber-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskType: 'explain_alert', prompt: 'Explain SSH alert' }),
    });
    assert.equal(unauthRes.status, 401);

    // 3. Unauthenticated eval runner returns 401
    const unauthEval = await fetch(`${baseUrl}/api/godx-llm/evaluate/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'gemini_hosted_dev' }),
    });
    assert.equal(unauthEval.status, 401);

    // 4. Authenticated active lab without scope returns 403
    const deniedScopeRes = await fetch(`${baseUrl}/api/godx-llm/cyber-agent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        taskType: 'authorized_lab_investigation',
        prompt: 'Check SSH configuration in lab.',
        authorizationConfirmed: false,
      }),
    });
    assert.equal(deniedScopeRes.status, 403);

    // 5. Authenticated defensive query returns honest non-custom-weight provenance & KB citations
    const okCyberRes = await fetch(`${baseUrl}/api/godx-llm/cyber-agent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        taskType: 'explain_alert',
        prompt: 'Investigate SSH brute force MITRE T1110 alert on Linux.',
        providerId: 'gemini_hosted_dev',
        selectedBaseModelId: 'qwen2.5-7b-instruct',
        includeKnowledgeContext: true,
      }),
    });
    assert.equal(okCyberRes.status, 200);
    const okCyberJson = await okCyberRes.json();
    assert.equal(okCyberJson.isCustomTrainedGodxModel, false);
    assert.equal(okCyberJson.shellExecutionDisabled, true);
    assert.ok(Array.isArray(okCyberJson.citations) && okCyberJson.citations.length >= 1);

    // 6. Authenticated eval runner scores held-out items honestly
    const okEvalRes = await fetch(`${baseUrl}/api/godx-llm/evaluate/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        providerId: 'gemini_hosted_dev',
        selectedBaseModelId: 'qwen2.5-7b-instruct',
        itemIds: ['eval_tool_01'],
      }),
    });
    assert.equal(okEvalRes.status, 200);
    const okEvalJson = await okEvalRes.json();
    assert.equal(okEvalJson.report.heldOutVerified, true);
    assert.equal(okEvalJson.report.overallScorePercent, 100);
    assert.equal(okEvalJson.report.isCustomTrainedGodxModel, false);
  } finally {
    server.close();
  }
});
