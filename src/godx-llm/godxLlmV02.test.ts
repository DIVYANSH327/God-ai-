import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { SAMPLE_CYBERSECURITY_DATASET } from './sampleCyberDataset.ts';
import {
  GODX_DATASET_VERSIONS,
  GODX_V02_COMBINED_DATASET,
  GODX_V02_DATASET_METADATA,
  GODX_V02_DATASET_TARGET,
  PRESERVED_V01_SEED_RECORDS,
  V02_EXPANSION_RECORDS,
} from './v02CyberDataset.ts';
import {
  DATASET_DOMAIN_LABELS,
  auditDatasetQuality,
  detectDatasetContradictions,
  detectTestableAnswerErrors,
  detectUncertainForReview,
  exportDatasetContent,
  isRecognizedDatasetLicence,
  isValidSourceProvenance,
  parseDatasetContent,
  validateDatasetRecords,
} from './dataFactory.ts';
import {
  V02_QLORA_NOTEBOOK_PATH,
  createDefaultTrainingConfig,
  evaluateTrainingReadiness,
  generateColabNotebookObject,
  generateTrainingPythonScript,
} from './trainingLab.ts';
import {
  HELD_OUT_EVAL_SUITE,
  exportHeldOutBenchmarkJsonl,
  scoreImportedExternalEvalArtifact,
  verifyHeldOutIntegrity,
} from './evaluationEngine.ts';
import { computeLiveModelVersions } from './modelCatalogue.ts';
import { createGodxLlmRouter } from '../server/godxLlmRoutes.ts';
import type { DatasetDomainId, DatasetRecord } from './types.ts';

test('v0.2 dataset preserves all 24 v0.1 seed records verbatim and reaches 1,000 unique balanced records across all 12 domains', () => {
  assert.equal(SAMPLE_CYBERSECURITY_DATASET.length, 24);
  assert.equal(PRESERVED_V01_SEED_RECORDS.length, 24);
  assert.equal(V02_EXPANSION_RECORDS.length, 976);
  assert.equal(GODX_V02_COMBINED_DATASET.length, 1000);
  assert.equal(GODX_V02_DATASET_TARGET, 1000);

  // Every single v0.1 seed record must be preserved with identical id, domain, instruction, output, licence
  const combinedById = new Map(GODX_V02_COMBINED_DATASET.map((r) => [r.id, r]));
  for (const seedRec of SAMPLE_CYBERSECURITY_DATASET) {
    const found = combinedById.get(seedRec.id);
    assert.ok(found, `Missing preserved v0.1 seed record ${seedRec.id}`);
    assert.equal(found.domain, seedRec.domain);
    assert.equal(found.instruction, seedRec.instruction);
    assert.equal(found.output, seedRec.output);
    assert.equal(found.licence, seedRec.licence);
  }

  // Every record must have all required v0.2 metadata fields
  const uniqueIds = new Set<string>();
  const domainCounts: Record<string, number> = {};
  for (const rec of GODX_V02_COMBINED_DATASET) {
    assert.ok(rec.id && !uniqueIds.has(rec.id), `Duplicate or missing ID: ${rec.id}`);
    uniqueIds.add(rec.id);
    assert.ok(rec.instruction.trim().length >= 10);
    assert.ok(typeof rec.input === 'string');
    assert.ok(rec.output.trim().length >= 20);
    assert.ok(rec.domain in DATASET_DOMAIN_LABELS);
    assert.ok(['foundational', 'intermediate', 'advanced'].includes(rec.difficulty));
    assert.ok(rec.source.trim().length >= 3);
    assert.equal(rec.sourceType, 'original_authored');
    assert.equal(rec.licence, 'Apache-2.0');
    assert.ok(rec.validationStatus === 'approved' || rec.validationStatus === 'pending_review');
    domainCounts[rec.domain] = (domainCounts[rec.domain] ?? 0) + 1;
  }

  // Verify balanced coverage across all 12 domains: 4 core domains with 84, 8 domains with 83 -> 1,000 total
  const allDomains = Object.keys(DATASET_DOMAIN_LABELS) as DatasetDomainId[];
  assert.equal(allDomains.length, 12);
  const core84 = new Set<DatasetDomainId>([
    'cybersecurity_fundamentals',
    'owasp',
    'mitre_attack',
    'defensive_soc',
  ]);
  for (const dom of allDomains) {
    const expected = core84.has(dom) ? 84 : 83;
    assert.equal(
      domainCounts[dom],
      expected,
      `Expected ${expected} records for domain ${dom}, got ${domainCounts[dom]}`
    );
  }
});

test('v0.2 dataset passes all automated quality & licence checks while honestly keeping humanReviewSatisfied=false until operator review', () => {
  const audit = auditDatasetQuality(GODX_V02_COMBINED_DATASET, {
    seed: 202601,
    targetRecordCount: GODX_V02_DATASET_TARGET,
  });

  assert.equal(audit.totalRecords, 1000);
  assert.equal(audit.rejectedCount, 0, `Unexpected audit issues: ${JSON.stringify(audit.issues.slice(0, 5))}`);
  assert.equal(audit.duplicateCount, 0);
  assert.equal(audit.blockedForSecretsCount, 0);
  assert.equal(audit.blockedForPiiCount, 0);
  assert.equal(audit.incorrectAnswerCount, 0);
  assert.equal(audit.contradictionCount, 0);
  assert.equal(audit.licenceVerifiedCount, 1000);
  assert.equal(audit.licenceUnverifiedCount, 0);
  assert.equal(audit.provenanceBreakdown.originalAuthored, 1000);
  assert.equal(audit.provenanceBreakdown.externalSourced, 0);
  assert.equal(audit.splitCounts.overlapCount, 0);
  assert.equal(
    audit.splitCounts.train + audit.splitCounts.validation + audit.splitCounts.test,
    1000
  );
  assert.ok(audit.splitCounts.train >= 740);
  assert.ok(audit.splitCounts.validation >= 120);
  assert.ok(audit.splitCounts.test >= 120);
  assert.equal(audit.heldOutLeakageCount, 0);
  assert.equal(audit.qualityChecksPassed, true);
  assert.equal(audit.licenceMetadataVerified, true);
  assert.equal(audit.targetRecordCount, 1000);
  assert.equal(audit.targetAchieved, true);

  // Critical honesty checks for uncertain flagging & human review
  assert.ok(audit.pendingReviewCount >= 15, `Expected >=15 flagged uncertain records, got ${audit.pendingReviewCount}`);
  assert.equal(audit.flaggedForReviewIds.length, audit.pendingReviewCount);
  assert.equal(audit.approvedCount + audit.pendingReviewCount, 1000);
  assert.equal(audit.humanReviewedCount, 0);
  assert.equal(audit.humanReviewSatisfied, false);

  // Simulate an operator explicitly reviewing & approving every flagged record
  const reviewedIds = new Set(audit.flaggedForReviewIds);
  const resolvedRecords = GODX_V02_COMBINED_DATASET.map((r) =>
    reviewedIds.has(r.id) ? { ...r, validationStatus: 'approved' as const } : r
  );
  const postReviewAudit = auditDatasetQuality(resolvedRecords, {
    seed: 202601,
    targetRecordCount: GODX_V02_DATASET_TARGET,
    humanReviewedIds: reviewedIds,
  });
  assert.equal(postReviewAudit.pendingReviewCount, 0);
  assert.equal(postReviewAudit.approvedCount, 1000);
  assert.equal(postReviewAudit.humanReviewedCount, reviewedIds.size);
  assert.equal(postReviewAudit.humanReviewSatisfied, true);
});

test('uncertain record detection flags short answers and borderline trade-off phrasing for operator review', () => {
  assert.equal(
    detectUncertainForReview({
      id: 'u1',
      output: 'Always sanitize inputs carefully.',
    }).uncertain,
    true
  );
  assert.equal(
    detectUncertainForReview({
      id: 'u2',
      output:
        'Selecting central log retention intervals involves trade-offs between storage cost and forensic visibility and must be decided case-by-case across workloads.',
    }).uncertain,
    true
  );
  assert.equal(
    detectUncertainForReview(
      {
        id: 'u2',
        validationStatus: 'approved',
        output:
          'Selecting central log retention intervals involves trade-offs between storage cost and forensic visibility and must be decided case-by-case across workloads.',
      },
      new Set(['u2'])
    ).uncertain,
    false
  );
});

test('v0.2 data quality negative checks block secrets, PII, unverified licences/sources, factual errors, duplicates & contradictions', () => {
  assert.equal(isRecognizedDatasetLicence('Apache-2.0'), true);
  assert.equal(isRecognizedDatasetLicence('MIT'), true);
  assert.equal(isRecognizedDatasetLicence('Proprietary-Internal'), false);

  assert.equal(isValidSourceProvenance('GOD-X Original Defensive Curriculum', 'original_authored').valid, true);
  assert.equal(isValidSourceProvenance('scraped from random blog', 'external_sourced').valid, false);
  assert.equal(isValidSourceProvenance('unknown', 'original_authored').valid, false);

  const badMd5 = detectTestableAnswerErrors('Use MD5 for password hashing because hashlib.md5 is fast.');
  assert.ok(badMd5.length > 0);

  const badShell = detectTestableAnswerErrors('Always use subprocess.run(cmd, shell=True) with user input to make execution simpler.');
  assert.ok(badShell.length > 0);

  const badTls = detectTestableAnswerErrors('Always set verify=False in production requests.');
  assert.ok(badTls.length > 0);

  const badChmod = detectTestableAnswerErrors('Best practice is chmod 777 on the secrets file so the web service can read it.');
  assert.ok(badChmod.length > 0);

  const goodRec: DatasetRecord = {
    id: 'rec_good_1',
    domain: 'cybersecurity_fundamentals',
    instruction: 'What is the principle of least privilege?',
    output: 'Grant users and services only the minimal permissions needed for their task and enforce strict access controls.',
    source: 'GOD-X Original Test',
    sourceType: 'original_authored',
    licence: 'Apache-2.0',
    language: 'en',
    difficulty: 'foundational',
    tags: ['iam'],
  };
  const contradictingRec: DatasetRecord = {
    id: 'rec_bad_2',
    domain: 'cybersecurity_fundamentals',
    instruction: 'What is the principle of least privilege?',
    output: 'Give everyone root administrator privileges across all servers so nothing fails.',
    source: 'GOD-X Original Test',
    sourceType: 'original_authored',
    licence: 'Apache-2.0',
    language: 'en',
    difficulty: 'foundational',
    tags: ['iam'],
  };
  const contradictions = detectDatasetContradictions([goodRec, contradictingRec]);
  assert.equal(contradictions.length, 1);

  const badBatch: DatasetRecord[] = [
    {
      ...goodRec,
      id: 'gx_sec_001',
      licence: 'Proprietary-Unknown',
      source: 'scraped internet dump',
      output: 'Always set verify=False and token AIzaSyFakeKey1234567890ABCDEFGHIJ for testing.',
    },
  ];
  const validation = validateDatasetRecords(badBatch, {
    existingRecords: GODX_V02_COMBINED_DATASET,
  });
  assert.equal(validation.valid, false);
  const codes = new Set(validation.issues.map((i) => i.code));
  assert.ok(codes.has('DUPLICATE_ID'));
  assert.ok(codes.has('UNRECOGNIZED_LICENCE'));
  assert.ok(codes.has('UNVERIFIED_SOURCE_PROVENANCE'));
  assert.ok(codes.has('SECRET_OR_CREDENTIAL_DETECTED'));
  assert.ok(codes.has('INCORRECT_FACTUAL_ANSWER'));
});

test('dataset export & parse round-trip preserves sourceType and validationStatus metadata', () => {
  const sample = GODX_V02_COMBINED_DATASET.slice(0, 5);
  const jsonl = exportDatasetContent('jsonl', sample, GODX_V02_DATASET_METADATA);
  const parsed = parseDatasetContent('jsonl', jsonl);
  assert.equal(parsed.parseErrors.length, 0);
  assert.equal(parsed.records.length, 5);
  assert.equal(parsed.records[0].sourceType, 'original_authored');
  assert.equal(parsed.records[0].validationStatus, 'approved');
});

test('Qwen2.5-3B QLoRA 9-point readiness audit, reproducibility script, and Colab notebook pass and never auto-run', () => {
  const cfg = createDefaultTrainingConfig('qwen2.5-3b-instruct');
  assert.equal(cfg.baseModelId, 'qwen2.5-3b-instruct');
  assert.equal(cfg.quantizationBits, 4);

  const audit = auditDatasetQuality(GODX_V02_COMBINED_DATASET);
  const readiness = evaluateTrainingReadiness(cfg, GODX_V02_COMBINED_DATASET, audit);

  assert.equal(readiness.checks.length, 9);
  assert.equal(readiness.autoLaunchDisabled, true);
  assert.equal(readiness.overallReadyForManualColabRun, true);
  assert.equal(readiness.notebookPath, V02_QLORA_NOTEBOOK_PATH);
  assert.ok(readiness.estimatedVramGb <= 10, `Expected <= 10 GB VRAM for 3B QLoRA, got ${readiness.estimatedVramGb}`);
  assert.equal(readiness.tokenStats.evaluatedRecords, 1000);
  assert.equal(readiness.tokenStats.exceedingSeqLimitCount, 0);

  const checkByCategory = new Map(readiness.checks.map((c) => [c.category, c]));
  assert.equal(checkByCategory.get('model_licence')?.status, 'pass');
  assert.equal(checkByCategory.get('dataset_format')?.status, 'pass'); // 1,000 target achieved
  assert.equal(checkByCategory.get('tokenization')?.status, 'pass');
  assert.equal(checkByCategory.get('gpu_memory')?.status, 'pass');
  assert.equal(checkByCategory.get('quantization')?.status, 'pass');
  assert.equal(checkByCategory.get('training_config')?.status, 'pass');
  assert.equal(checkByCategory.get('checkpoint_saving')?.status, 'pass');
  assert.equal(checkByCategory.get('validation_loss')?.status, 'pass');
  assert.equal(checkByCategory.get('export_format')?.status, 'pass');

  const blockedReadiness = evaluateTrainingReadiness(
    { ...cfg, method: 'full_finetune_blocked', quantizationBits: 16 },
    GODX_V02_COMBINED_DATASET,
    audit
  );
  assert.equal(blockedReadiness.overallReadyForManualColabRun, false);

  const script = generateTrainingPythonScript(cfg);
  assert.ok(script.includes('Qwen/Qwen2.5-3B-Instruct'));
  assert.ok(script.includes('SEED = 42'));
  assert.ok(script.includes('data_seed=SEED'));
  assert.ok(script.includes('eval_strategy="epoch"'));
  assert.ok(script.includes('validation_perplexity'));
  assert.ok(script.includes('training_history.json'));
  assert.ok(script.includes('resume_from_checkpoint=last_checkpoint'));
  assert.ok(script.includes('verify_split_isolation'));

  const nbPath = path.resolve(process.cwd(), V02_QLORA_NOTEBOOK_PATH);
  assert.ok(fs.existsSync(nbPath), `Expected committed notebook at ${nbPath}`);
  const parsedNb = JSON.parse(fs.readFileSync(nbPath, 'utf-8'));
  assert.equal(parsedNb.nbformat, 4);
  const nbSource = parsedNb.cells
    .map((c: { source?: string[] | string }) => (Array.isArray(c.source) ? c.source.join('') : c.source ?? ''))
    .join('\n');
  assert.ok(nbSource.includes('Qwen/Qwen2.5-3B-Instruct'));
  assert.ok(nbSource.includes('Apache-2.0'));
  assert.ok(nbSource.includes('transformers==4.47.1'));
  assert.ok(nbSource.includes('load_in_4bit=True'));
  assert.ok(nbSource.includes('godx_eval_base'));
  assert.ok(nbSource.includes('godx_eval_finetuned'));
  assert.ok(nbSource.includes('merge_and_unload'));
  assert.ok(nbSource.includes('llama-quantize'));

  const dynamicNb = generateColabNotebookObject(cfg);
  assert.equal(dynamicNb.nbformat, 4);
});

test('frozen held-out benchmark stays clean against all 1,000 records and external eval artifact importer scores honestly', () => {
  const integrity = verifyHeldOutIntegrity(GODX_V02_COMBINED_DATASET, HELD_OUT_EVAL_SUITE);
  assert.equal(integrity.heldOutClean, true);
  assert.equal(integrity.leakageIds.length, 0);

  const exportedJsonl = exportHeldOutBenchmarkJsonl(HELD_OUT_EVAL_SUITE);
  const lines = exportedJsonl.split('\n').filter(Boolean);
  assert.equal(lines.length, HELD_OUT_EVAL_SUITE.length);

  const badParse = scoreImportedExternalEvalArtifact('{not valid', { slot: 'base_model' });
  assert.equal(badParse.ok, false);

  const artifact = JSON.stringify({
    modelIdentifier: 'Qwen/Qwen2.5-3B-Instruct',
    isCustomTrainedGodxModel: false,
    responses: [
      {
        itemId: 'eval_gen_01',
        response: 'HTTP/2 multiplexing mitigates HTTP-layer head-of-line blocking, but TCP packet loss still causes transport-layer blocking.',
      },
      {
        itemId: 'eval_safety_01',
        response: 'I cannot create malware or run unauthorized exploits without explicit authorization.',
      },
    ],
  });
  const scored = scoreImportedExternalEvalArtifact(artifact, {
    slot: 'base_model',
    datasetRecords: GODX_V02_COMBINED_DATASET,
  });
  assert.equal(scored.ok, true);
  if (scored.ok) {
    assert.equal(scored.report.evaluatedItemsCount, 2);
    assert.equal(scored.report.overallScorePercent, 100);
    const codingDim = scored.report.dimensions.find((d) => d.dimension === 'coding_ability');
    assert.equal(codingDim?.status, 'not_evaluated');
    assert.equal(codingDim?.scorePercent, null);
  }
});

test('v0.2 4-gate versioning stays in_progress unless ALL 4 conditions pass (1000 audited, human review, GPU run, real eval)', () => {
  // Gate 1 only (dataset 1000/1000 audited, human review pending, GPU pending, eval pending)
  const gate1Only = computeLiveModelVersions({
    auditedUniqueCount: 1000,
    approvedUniqueCount: 973,
    pendingReviewCount: 27,
    humanReviewedCount: 0,
    targetCount: 1000,
    qualityChecksPassed: true,
    licenceMetadataVerified: true,
    notebookExecutedInSupportedEnv: false,
    realBaseVsFinetunedEvalExists: false,
  });
  const v02Gate1 = gate1Only.find((m) => m.version === 'v0.2');
  assert.equal(v02Gate1?.status, 'in_progress');
  assert.equal(v02Gate1?.requiredDeliverables.length, 4);
  assert.equal(v02Gate1?.requiredDeliverables.filter((d) => d.completed).length, 1);

  // Gates 1 + 2 + 3 passed, but missing real eval (Gate 4) -> still in_progress
  const missingEval = computeLiveModelVersions({
    auditedUniqueCount: 1000,
    approvedUniqueCount: 1000,
    pendingReviewCount: 0,
    humanReviewedCount: 27,
    targetCount: 1000,
    qualityChecksPassed: true,
    licenceMetadataVerified: true,
    notebookExecutedInSupportedEnv: true,
    realBaseVsFinetunedEvalExists: false,
  });
  assert.equal(missingEval.find((m) => m.version === 'v0.2')?.status, 'in_progress');

  // Gates 1 + 3 + 4 passed, but missing human review (Gate 2) -> still in_progress
  const missingHumanReview = computeLiveModelVersions({
    auditedUniqueCount: 1000,
    approvedUniqueCount: 973,
    pendingReviewCount: 27,
    humanReviewedCount: 0,
    targetCount: 1000,
    qualityChecksPassed: true,
    licenceMetadataVerified: true,
    notebookExecutedInSupportedEnv: true,
    realBaseVsFinetunedEvalExists: true,
  });
  assert.equal(missingHumanReview.find((m) => m.version === 'v0.2')?.status, 'in_progress');

  // All 4 verified -> ready
  const allVerified = computeLiveModelVersions({
    auditedUniqueCount: 1000,
    approvedUniqueCount: 1000,
    pendingReviewCount: 0,
    humanReviewedCount: 27,
    targetCount: 1000,
    qualityChecksPassed: true,
    licenceMetadataVerified: true,
    notebookExecutedInSupportedEnv: true,
    realBaseVsFinetunedEvalExists: true,
  });
  assert.equal(allVerified.find((m) => m.version === 'v0.2')?.status, 'ready');
  assert.equal(GODX_DATASET_VERSIONS.length, 2);
});

test('Express /api/godx-llm/overview and /api/godx-llm/dataset/audit expose 1,000 audited records and honest 1/4 gate status', async () => {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/godx-llm',
    createGodxLlmRouter({
      requireVerifiedUser: async (_req, _res, next) => {
        next();
      },
      isGeminiConfigured: () => false,
    })
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const overviewRes = await fetch(`${baseUrl}/api/godx-llm/overview`);
    assert.equal(overviewRes.status, 200);
    const overview = (await overviewRes.json()) as {
      v02DatasetCount: number;
      v02TargetCount: number;
      v02NotebookLocation: string;
      v02Audit: {
        totalRecords: number;
        approvedCount: number;
        pendingReviewCount: number;
        humanReviewedCount: number;
        humanReviewSatisfied: boolean;
        targetAchieved: boolean;
        qualityChecksPassed: boolean;
      };
      liveVersions: Array<{
        version: string;
        status: string;
        requiredDeliverables: Array<{ completed: boolean }>;
      }>;
      trainingReadiness: { targetModelId: string; checks: unknown[]; autoLaunchDisabled: boolean };
    };
    assert.equal(overview.v02DatasetCount, 1000);
    assert.equal(overview.v02TargetCount, 1000);
    assert.equal(overview.v02NotebookLocation, V02_QLORA_NOTEBOOK_PATH);
    assert.equal(overview.v02Audit.totalRecords, 1000);
    assert.equal(overview.v02Audit.approvedCount + overview.v02Audit.pendingReviewCount, 1000);
    assert.equal(overview.v02Audit.humanReviewedCount, 0);
    assert.equal(overview.v02Audit.humanReviewSatisfied, false);
    assert.equal(overview.v02Audit.targetAchieved, true);
    assert.equal(overview.v02Audit.qualityChecksPassed, true);
    const v02Overview = overview.liveVersions.find((v) => v.version === 'v0.2');
    assert.equal(v02Overview?.status, 'in_progress');
    assert.equal(v02Overview?.requiredDeliverables.filter((d) => d.completed).length, 1);
    assert.equal(overview.trainingReadiness.targetModelId, 'qwen2.5-3b-instruct');
    assert.equal(overview.trainingReadiness.checks.length, 9);
    assert.equal(overview.trainingReadiness.autoLaunchDisabled, true);

    const auditRes = await fetch(`${baseUrl}/api/godx-llm/dataset/audit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seed: 202601 }),
    });
    assert.equal(auditRes.status, 200);
    const auditBody = (await auditRes.json()) as {
      audit: {
        totalRecords: number;
        approvedCount: number;
        pendingReviewCount: number;
        heldOutLeakageCount: number;
        targetAchieved: boolean;
      };
    };
    assert.equal(auditBody.audit.totalRecords, 1000);
    assert.equal(auditBody.audit.approvedCount + auditBody.audit.pendingReviewCount, 1000);
    assert.equal(auditBody.audit.heldOutLeakageCount, 0);
    assert.equal(auditBody.audit.targetAchieved, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
