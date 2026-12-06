import assert from 'node:assert/strict';
import test from 'node:test';
import {
  KAGGLE_PAYLOAD_LIMIT_BYTES,
  validateKaggleRunPayload,
} from './kaggleValidation.ts';
import {
  ASSET_LIFECYCLE_STATES,
  canTransitionLifecycleState,
  classifyDiscoveredAsset,
  deduplicateDiscoveredAssets,
  type DiscoveredAssetRecord,
} from './discoveryEngine.ts';
import {
  DEFAULT_GOD_VOICE,
  GOD_FIRST_GREETING,
  buildGodVoiceSystemInstruction,
  computeNormalizedRmsAmplitude,
  detectSpokenLanguage,
  splitTextForCaptions,
} from './voiceLogic.ts';

test('Kaggle validator accepts valid experiment payload and normalizes metrics', () => {
  const res = validateKaggleRunPayload({
    runId: 'kaggle_run_2026_001',
    experimentName: 'Sentinel Anomaly Detector v3',
    notebookSlug: 'neha/sentinel-anomaly-v3',
    modelName: 'xgboost-2.1',
    framework: 'xgboost',
    status: 'completed',
    datasetProvenance: {
      datasetRef: 'kaggle/cic-ids-2017-cleaned',
      version: 'v2.4',
      sourceUrl: 'https://www.kaggle.com/datasets/example/cic-ids',
      checksumSha256: 'abc123def456',
      license: 'CC-BY-4.0',
    },
    metrics: { f1_score: 0.9412349, auc_roc: 0.9821 },
    resultSummary: 'Achieved 0.9412 macro-F1 on held-out validation fold.',
    runTimestamp: '2026-11-24T10:15:00Z',
  });

  assert.equal(res.valid, true);
  assert.equal(res.normalized?.runId, 'kaggle_run_2026_001');
  assert.equal(res.normalized?.metrics.f1_score, 0.941235);
  assert.equal(KAGGLE_PAYLOAD_LIMIT_BYTES, 262_144);
});

test('Kaggle validator rejects invalid runId, unsafe URLs, operator keys, and NaN metrics', () => {
  assert.equal(validateKaggleRunPayload({ runId: 'x' }).valid, false);
  assert.equal(
    validateKaggleRunPayload({
      runId: 'valid-run-1',
      experimentName: 'Exp',
      modelName: 'm1',
      datasetProvenance: {
        datasetRef: 'ds/1',
        sourceUrl: 'javascript:alert(1)',
      },
      metrics: { acc: 0.9 },
      resultSummary: 'ok',
    }).valid,
    false
  );
  assert.equal(
    validateKaggleRunPayload({
      runId: 'valid-run-2',
      experimentName: 'Exp',
      modelName: 'm1',
      datasetProvenance: { datasetRef: 'ds/1' },
      metrics: { $gt: 0.9 },
      resultSummary: 'ok',
    }).valid,
    false
  );
  assert.equal(
    validateKaggleRunPayload({
      runId: 'valid-run-3',
      experimentName: 'Exp',
      modelName: 'm1',
      datasetProvenance: { datasetRef: 'ds/1' },
      metrics: { acc: Number.NaN },
      resultSummary: 'ok',
    }).valid,
    false
  );
});

test('Autonomous Discovery lifecycle enforces ownership, authorization, and verified heartbeat before ENROLLED', () => {
  assert.equal(ASSET_LIFECYCLE_STATES.length, 10);

  const blockNoOwner = canTransitionLifecycleState({
    from: 'DISCOVERED',
    to: 'ELIGIBLE_FOR_ENROLLMENT',
    ownershipVerified: false,
    deploymentAuthorized: true,
  });
  assert.equal(blockNoOwner.allowed, false);

  const blockNoHeartbeat = canTransitionLifecycleState({
    from: 'ENROLLMENT_PENDING',
    to: 'ENROLLED',
    ownershipVerified: true,
    deploymentAuthorized: true,
    enrolledAgentId: 'agent-123',
    heartbeatVerified: false,
  });
  assert.equal(blockNoHeartbeat.allowed, false);

  const allowVerifiedHeartbeat = canTransitionLifecycleState({
    from: 'ENROLLMENT_PENDING',
    to: 'ENROLLED',
    ownershipVerified: true,
    deploymentAuthorized: true,
    enrolledAgentId: 'agent-123',
    heartbeatVerified: true,
  });
  assert.equal(allowVerifiedHeartbeat.allowed, true);
});

test('Autonomous Discovery classifies assets accurately and deduplicates by hostname', () => {
  const dbClass = classifyDiscoveredAsset({
    hostname: 'postgres-primary.internal.example.com',
    source: 'authorized_gcp_connector',
  });
  assert.equal(dbClass.category, 'database');

  const webClass = classifyDiscoveredAsset({
    hostname: 'api.example.org',
    technologies: ['nginx'],
    source: 'public_dns_ct',
  });
  assert.equal(webClass.category, 'web_server');

  const baseAsset: DiscoveredAssetRecord = {
    id: 'disc-1',
    userId: 'u1',
    hostname: 'api.example.org',
    domain: 'example.org',
    category: 'web_server',
    lifecycleState: 'DISCOVERED',
    publicDnsRecords: ['A:93.184.216.34'],
    observedTechnologies: ['nginx'],
    source: 'public_dns_ct',
    sourceProvenance: 'DNS + CT',
    confidenceScore: 80,
    confidenceExplanation: 'Observed via public DNS.',
    ownershipVerified: false,
    deploymentAuthorized: false,
    enrolledAgentId: '',
    heartbeatVerified: false,
    relationships: [],
    riskNotes: [],
    firstDiscoveredAt: '2026-11-24T00:00:00Z',
    lastSeenAt: '2026-11-24T00:00:00Z',
    history: [],
  };

  const merged = deduplicateDiscoveredAssets(
    [baseAsset],
    [{ ...baseAsset, id: 'disc-2', observedTechnologies: ['Cloudflare'], lastSeenAt: '2026-11-25T00:00:00Z' }]
  );
  assert.equal(merged.merged.length, 1);
  assert.equal(merged.deduplicatedCount, 1);
  assert.ok(merged.merged[0].observedTechnologies.includes('Cloudflare'));
});

test('Voice logic detects English and Hindi, normalizes audio RMS, and splits captions', () => {
  assert.equal(detectSpokenLanguage('नमस्ते GOD, क्या हाल है?'), 'hi');
  assert.equal(detectSpokenLanguage('Namaste, server status batao'), 'hi');
  assert.equal(detectSpokenLanguage('Check the Sentinel fleet status please'), 'en');
  assert.equal(detectSpokenLanguage('Hello', 'hi-IN'), 'hi');

  // Silence (all 128) -> 0 amplitude; loud oscillation -> > 0.5
  assert.equal(computeNormalizedRmsAmplitude(new Uint8Array(64).fill(128)), 0);
  const loud = new Uint8Array(64).map((_, idx) => (idx % 2 === 0 ? 220 : 36));
  assert.ok(computeNormalizedRmsAmplitude(loud) > 0.5);

  const captions = splitTextForCaptions('Sentinel fleet is healthy. Zero critical incidents detected.');
  assert.equal(captions.length, 2);

  assert.equal(DEFAULT_GOD_VOICE, 'Fenrir');
  assert.equal(
    GOD_FIRST_GREETING,
    "Hello. GOD is online. I'm listening. What would you like to explore today?"
  );

  const hiPrompt = buildGodVoiceSystemInstruction('hi', { hasGreeted: false });
  assert.ok(hiPrompt.includes('Hindi'));
  assert.ok(hiPrompt.includes('Hinglish'));
  assert.ok(hiPrompt.includes('INVESTIGATION MODE'));
  assert.ok(hiPrompt.includes('Require authorization for infrastructure actions'));
  assert.ok(hiPrompt.includes(GOD_FIRST_GREETING));

  const followUpPrompt = buildGodVoiceSystemInstruction('en', { hasGreeted: true });
  assert.ok(followUpPrompt.includes('Indian English'));
  assert.ok(followUpPrompt.includes('Do NOT repeat greetings'));
});
