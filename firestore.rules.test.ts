import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  setLogLevel,
  updateDoc,
  where,
  type Firestore,
} from 'firebase/firestore';

const rulesSource = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
const blueprint = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf8')
) as {
  entities: Record<string, unknown>;
  firestore: Record<string, unknown>;
};

const EXPECTED_22_ENTITIES = [
  'AgentApproval',
  'AgentMission',
  'AgentRegistryConfig',
  'AgentTaskOutput',
  'AuditEvent',
  'BehaviourInsight',
  'Conversation',
  'CveAdvisory',
  'DiscoveredAsset',
  'DiscoveryRun',
  'ExternalConnectorConfig',
  'KaggleRun',
  'KnowledgeNode',
  'Message',
  'NetworkAsset',
  'PrivateAccount',
  'ResearchMonitor',
  'ResearchReport',
  'SentinelHeartbeat',
  'TaskRecord',
  'TechAnalysis',
  'UserProfile',
];

let testEnv: RulesTestEnvironment;

const ALICE_UID = 'user_alice_p3';
const BOB_UID = 'user_bob_attacker';
const ADMIN_UID = 'user_admin_other';
const UNVERIFIED_UID = 'user_unverified_p3';

function getEmulatorHostAndPort(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST?.trim() || '127.0.0.1:8080';
  const [host, portStr] = raw.split(':');
  const port = Number.parseInt(portStr || '8080', 10);
  return { host: host || '127.0.0.1', port: Number.isFinite(port) ? port : 8080 };
}

function asAlice(): Firestore {
  return testEnv
    .authenticatedContext(ALICE_UID, {
      email: 'alice@godx.test',
      email_verified: true,
    })
    .firestore() as unknown as Firestore;
}

function asBobAttacker(): Firestore {
  return testEnv
    .authenticatedContext(BOB_UID, {
      email: 'bob@godx.test',
      email_verified: true,
    })
    .firestore() as unknown as Firestore;
}

function asOtherAdmin(): Firestore {
  return testEnv
    .authenticatedContext(ADMIN_UID, {
      email: 'admin@godx.test',
      email_verified: true,
      admin: true,
    })
    .firestore() as unknown as Firestore;
}

function asUnverifiedAlice(): Firestore {
  return testEnv
    .authenticatedContext(ALICE_UID, {
      email: 'alice@godx.test',
      email_verified: false,
    })
    .firestore() as unknown as Firestore;
}

function asUnverifiedNewUser(): Firestore {
  return testEnv
    .authenticatedContext(UNVERIFIED_UID, {
      email: 'unverified@godx.test',
      email_verified: false,
    })
    .firestore() as unknown as Firestore;
}

function asUnauthenticated(): Firestore {
  return testEnv.unauthenticatedContext().firestore() as unknown as Firestore;
}

function makeAliceProfilePayload() {
  return {
    uid: ALICE_UID,
    displayName: 'Alice Operator',
    photoURL: 'https://lh3.googleusercontent.com/alice.png',
    executionMode: 'cloud',
    emergencyStop: false,
    allowWebResearch: true,
    allowFileAnalysis: true,
    allowLocalBridge: false,
    allowAutomationQueue: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

async function seedAliceProfileAndConversation(): Promise<void> {
  const aliceDb = asAlice();
  const profileRef = doc(aliceDb, 'users', ALICE_UID);
  const existingProfile = await getDoc(profileRef).catch(() => null);
  if (!existingProfile?.exists()) {
    await assertSucceeds(setDoc(profileRef, makeAliceProfilePayload()));
  }
}

before(async () => {
  setLogLevel('error');
  const { host, port } = getEmulatorHostAndPort();
  testEnv = await initializeTestEnvironment({
    projectId: 'demo-godx-rules',
    firestore: {
      host,
      port,
      rules: rulesSource,
    },
  });
  await testEnv.clearFirestore();
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

// ============================================================================
// 0. Structural Parity Check Across All 22 Blueprint Entities
// ============================================================================
test('Firestore Rules [0]: All 22 firebase-blueprint.json entities & paths match firestore.rules', () => {
  assert.ok(rulesSource.includes("rules_version = '2';"));
  assert.ok(
    rulesSource.includes('match /{document=**} {\n      allow read, write: if false;\n    }')
  );

  const entityKeys = Object.keys(blueprint.entities).sort();
  assert.equal(entityKeys.length, 22);
  assert.deepEqual(entityKeys, EXPECTED_22_ENTITIES);

  const pathKeys = Object.keys(blueprint.firestore);
  assert.equal(pathKeys.length, 22);

  const expectedMatchFragments = [
    'match /users/{userId}',
    'match /private/{docId}',
    'match /conversations/{conversationId}',
    'match /messages/{messageId}',
    'match /tasks/{taskId}',
    'match /auditEvents/{eventId}',
    'match /networkAssets/{assetId}',
    'match /researchReports/{reportId}',
    'match /knowledgeNodes/{nodeId}',
    'match /behaviourInsights/{insightId}',
    'match /techAnalyses/{analysisId}',
    'match /cveAdvisories/{advisoryId}',
    'match /researchMonitors/{monitorId}',
    'match /sentinelHeartbeats/{heartbeatId}',
    'match /kaggle_runs/{runId}',
    'match /discoveredAssets/{assetId}',
    'match /discoveryRuns/{runId}',
    'match /agentConfigs/{agentId}',
    'match /agentMissions/{missionId}',
    'match /agentOutputs/{outputId}',
    'match /agentApprovals/{approvalId}',
    'match /externalConnectors/{connectorId}',
  ];

  for (const fragment of expectedMatchFragments) {
    assert.ok(rulesSource.includes(fragment), `Missing rules match block: ${fragment}`);
  }
});

// ============================================================================
// Entity 1: UserProfile (/users/{userId})
// ============================================================================
test('Entity 1 [UserProfile]: owner lifecycle, allowed updates, shadow-field/immutable/delete blocks, and tenant/admin isolation', async () => {
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();
  const unauthDb = asUnauthenticated();
  const unverifiedDb = asUnverifiedNewUser();

  // Unverified user cannot create their own profile
  await assertFails(
    setDoc(doc(unverifiedDb, 'users', UNVERIFIED_UID), {
      ...makeAliceProfilePayload(),
      uid: UNVERIFIED_UID,
    })
  );

  // Forged client timestamp rejected
  await assertFails(
    setDoc(doc(aliceDb, 'users', ALICE_UID), {
      ...makeAliceProfilePayload(),
      createdAt: Timestamp.fromMillis(1000),
    })
  );

  // Verified owner create & get succeed
  await assertSucceeds(setDoc(doc(aliceDb, 'users', ALICE_UID), makeAliceProfilePayload()));
  await assertSucceeds(getDoc(doc(aliceDb, 'users', ALICE_UID)));

  // Listing /users is denied for everyone (including owner and admin claim)
  await assertFails(getDocs(collection(aliceDb, 'users')));
  await assertFails(getDocs(collection(adminDb, 'users')));
  await assertFails(getDocs(collection(unauthDb, 'users')));

  // Cross-tenant user, other admin claim, and unauth cannot read or modify Alice's profile
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID)));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID)));
  await assertFails(getDoc(doc(unauthDb, 'users', ALICE_UID)));

  // Valid allowlisted updates succeed
  await assertSucceeds(
    updateDoc(doc(aliceDb, 'users', ALICE_UID), {
      emergencyStop: true,
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    updateDoc(doc(aliceDb, 'users', ALICE_UID), {
      executionMode: 'hybrid',
      updatedAt: serverTimestamp(),
    })
  );

  // Shadow field injection (isAdmin: true) & immutable createdAt mutation rejected
  await assertFails(
    updateDoc(doc(aliceDb, 'users', ALICE_UID), {
      isAdmin: true,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(aliceDb, 'users', ALICE_UID), {
      emergencyStop: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Unverified owner cannot update
  await assertFails(
    updateDoc(doc(asUnverifiedAlice(), 'users', ALICE_UID), {
      emergencyStop: false,
      updatedAt: serverTimestamp(),
    })
  );

  // Profile deletion is denied
  await assertFails(deleteDoc(doc(aliceDb, 'users', ALICE_UID)));
  await assertFails(deleteDoc(doc(adminDb, 'users', ALICE_UID)));
});

// ============================================================================
// Entity 2: PrivateAccount (/users/{userId}/private/{docId})
// ============================================================================
test('Entity 2 [PrivateAccount]: split PII strictly enforces docId=account, auth email match, and zero cross-tenant/admin access', async () => {
  await seedAliceProfileAndConversation();
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();
  const unauthDb = asUnauthenticated();

  const validPii = {
    uid: ALICE_UID,
    email: 'alice@godx.test',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  // Wrong docId rejected
  await assertFails(setDoc(doc(aliceDb, 'users', ALICE_UID, 'private', 'other'), validPii));
  // Spoofed email rejected
  await assertFails(
    setDoc(doc(aliceDb, 'users', ALICE_UID, 'private', 'account'), {
      ...validPii,
      email: 'spoofed@evil.test',
    })
  );

  // Verified owner create & get succeed
  await assertSucceeds(setDoc(doc(aliceDb, 'users', ALICE_UID, 'private', 'account'), validPii));
  await assertSucceeds(getDoc(doc(aliceDb, 'users', ALICE_UID, 'private', 'account')));

  // List & delete denied for everyone; cross-tenant & admin-claim reads denied
  await assertFails(getDocs(collection(aliceDb, 'users', ALICE_UID, 'private')));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'private', 'account')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'private', 'account')));
  await assertFails(getDoc(doc(unauthDb, 'users', ALICE_UID, 'private', 'account')));
  await assertFails(deleteDoc(doc(aliceDb, 'users', ALICE_UID, 'private', 'account')));
});

// ============================================================================
// Entities 3 & 4: Conversation & Message
// ============================================================================
test('Entities 3 & 4 [Conversation & Message]: owner isolation, parent-existence check, append-only messages, and size bounds', async () => {
  await seedAliceProfileAndConversation();
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();
  const unauthDb = asUnauthenticated();

  const convId = 'conv_p3_1';
  const convRef = doc(aliceDb, 'users', ALICE_UID, 'conversations', convId);
  const convPayload = {
    id: convId,
    userId: ALICE_UID,
    title: 'Phase 3 Security Audit',
    lastIntent: 'security',
    lastMessagePreview: 'Checking rules',
    messageCount: 1,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  // Orphaned message write before parent conversation exists MUST fail
  await assertFails(
    setDoc(doc(aliceDb, 'users', ALICE_UID, 'conversations', 'conv_missing', 'messages', 'msg_orphan'), {
      id: 'msg_orphan',
      conversationId: 'conv_missing',
      userId: ALICE_UID,
      role: 'user',
      content: 'Orphan',
      intent: 'chat',
      agentModuleNote: '',
      modelUsed: 'gemini-4-hydrogen',
      createdAt: serverTimestamp(),
    })
  );

  // Create, get, filtered list, and allowed title update for Conversation
  await assertSucceeds(setDoc(convRef, convPayload));
  await assertSucceeds(getDoc(convRef));
  await assertSucceeds(
    getDocs(
      query(
        collection(aliceDb, 'users', ALICE_UID, 'conversations'),
        where('userId', '==', ALICE_UID)
      )
    )
  );
  await assertSucceeds(
    updateDoc(convRef, { title: 'Updated Title', updatedAt: serverTimestamp() })
  );

  // Cross-tenant, admin-claim, and unauth denied on Conversation
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'conversations', convId)));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'conversations', convId)));
  await assertFails(getDoc(doc(unauthDb, 'users', ALICE_UID, 'conversations', convId)));

  // Entity 4: Message inside existing conversation
  const msgId = 'msg_p3_1';
  const msgRef = doc(aliceDb, 'users', ALICE_UID, 'conversations', convId, 'messages', msgId);
  const validMsg = {
    id: msgId,
    conversationId: convId,
    userId: ALICE_UID,
    role: 'user',
    content: 'Audit all 22 Firestore entities.',
    intent: 'security',
    agentModuleNote: '',
    modelUsed: 'gemini-4-hydrogen',
    createdAt: serverTimestamp(),
  };

  // Oversized message (>32000 chars) rejected
  await assertFails(
    setDoc(doc(aliceDb, 'users', ALICE_UID, 'conversations', convId, 'messages', 'msg_big'), {
      ...validMsg,
      id: 'msg_big',
      content: 'x'.repeat(32500),
    })
  );

  // Valid message create, get, filtered list succeed
  await assertSucceeds(setDoc(msgRef, validMsg));
  await assertSucceeds(getDoc(msgRef));
  await assertSucceeds(
    getDocs(
      query(
        collection(aliceDb, 'users', ALICE_UID, 'conversations', convId, 'messages'),
        where('userId', '==', ALICE_UID),
        where('conversationId', '==', convId)
      )
    )
  );

  // Messages are append-only (update denied); cross-tenant & admin-claim denied
  await assertFails(updateDoc(msgRef, { content: 'Tampered' }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'conversations', convId, 'messages', msgId)));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'conversations', convId, 'messages', msgId)));

  // Owner cleanup deletes succeed
  await assertSucceeds(deleteDoc(msgRef));
  await assertSucceeds(deleteDoc(convRef));
});

// ============================================================================
// Entity 5: TaskRecord (/users/{userId}/tasks/{taskId})
// ============================================================================
test('Entity 5 [TaskRecord]: owner CRUD, terminal archived state lock, path ID hardening, and tenant isolation', async () => {
  await seedAliceProfileAndConversation();
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();

  const taskId = 'task_p3_1';
  const taskRef = doc(aliceDb, 'users', ALICE_UID, 'tasks', taskId);

  // Path ID poisoning & UID spoofing rejected
  await assertFails(
    setDoc(doc(aliceDb, 'users', ALICE_UID, 'tasks', 'bad$id!@#'), {
      id: 'bad$id!@#',
      userId: ALICE_UID,
      title: 'Bad ID',
      category: 'security',
      status: 'queued',
      priority: 'high',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(aliceDb, 'users', ALICE_UID, 'tasks', 'task_spoof'), {
      id: 'task_spoof',
      userId: BOB_UID,
      title: 'Spoofed UID',
      category: 'security',
      status: 'queued',
      priority: 'high',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Valid create, get, filtered list, archive transition
  await assertSucceeds(
    setDoc(taskRef, {
      id: taskId,
      userId: ALICE_UID,
      title: 'Verify Rules',
      category: 'security',
      status: 'queued',
      priority: 'high',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(getDoc(taskRef));
  await assertSucceeds(
    getDocs(query(collection(aliceDb, 'users', ALICE_UID, 'tasks'), where('userId', '==', ALICE_UID)))
  );
  await assertSucceeds(updateDoc(taskRef, { status: 'archived', updatedAt: serverTimestamp() }));

  // Terminal state resurrection (archived -> in_progress) MUST fail
  await assertFails(updateDoc(taskRef, { status: 'in_progress', updatedAt: serverTimestamp() }));

  // Cross-tenant & admin-claim denied
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'tasks', taskId)));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'tasks', taskId)));
  await assertSucceeds(deleteDoc(taskRef));
});

// ============================================================================
// Entity 6: AuditEvent (/users/{userId}/auditEvents/{eventId})
// ============================================================================
test('Entity 6 [AuditEvent]: strictly append-only immutable audit log with tenant isolation', async () => {
  await seedAliceProfileAndConversation();
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();

  const eventId = 'audit_p3_1';
  const ref = doc(aliceDb, 'users', ALICE_UID, 'auditEvents', eventId);

  await assertSucceeds(
    setDoc(ref, {
      id: eventId,
      userId: ALICE_UID,
      action: 'PHASE3_RULE_CHECK',
      category: 'security',
      severity: 'info',
      summary: 'Verified append-only Firestore audit record.',
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(getDoc(ref));
  await assertSucceeds(
    getDocs(
      query(collection(aliceDb, 'users', ALICE_UID, 'auditEvents'), where('userId', '==', ALICE_UID))
    )
  );

  // Update and delete denied even for owner and admin claim
  await assertFails(updateDoc(ref, { summary: 'Tampered' }));
  await assertFails(deleteDoc(ref));
  await assertFails(deleteDoc(doc(adminDb, 'users', ALICE_UID, 'auditEvents', eventId)));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'auditEvents', eventId)));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'auditEvents', eventId)));
});

// ============================================================================
// Entities 7–10: GIN v0.2 (NetworkAsset, ResearchReport, KnowledgeNode, BehaviourInsight)
// ============================================================================
test('Entities 7–10 [GIN v0.2]: NetworkAsset, ResearchReport, KnowledgeNode, and BehaviourInsight enforcement', async () => {
  await seedAliceProfileAndConversation();
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();

  // Entity 7: NetworkAsset
  const assetRef = doc(aliceDb, 'users', ALICE_UID, 'networkAssets', 'net_p3_1');
  const validAsset = {
    id: 'net_p3_1',
    userId: ALICE_UID,
    hostname: 'gw-edge-01',
    ipRange: '10.0.1.0/24',
    authorizedScope: 'corp-internal',
    assetType: 'gateway',
    status: 'nominal',
    dnsQueriesPerMin: 120,
    nxdomainRatio: 0.02,
    outboundMbps: 42.5,
    baselineMbps: 40.0,
    anomalyScore: 12,
    threatMatch: '',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  await assertFails(setDoc(assetRef, { ...validAsset, nxdomainRatio: 1.5 })); // out of bounds
  await assertSucceeds(setDoc(assetRef, validAsset));
  await assertSucceeds(getDoc(assetRef));
  await assertSucceeds(updateDoc(assetRef, { status: 'isolated', updatedAt: serverTimestamp() }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'networkAssets', 'net_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'networkAssets', 'net_p3_1')));
  await assertSucceeds(deleteDoc(assetRef));

  // Entity 8: ResearchReport (immutable update: false)
  const reportRef = doc(aliceDb, 'users', ALICE_UID, 'researchReports', 'rep_p3_1');
  await assertSucceeds(
    setDoc(reportRef, {
      id: 'rep_p3_1',
      userId: ALICE_UID,
      query: 'TLS 1.3 cipher recommendations',
      summary: 'Prefer AEAD ciphers with PFS.',
      facts: ['TLS 1.3 removes RSA key exchange.'],
      predictions: ['PQC hybrid KEM adoption increases.'],
      confidenceScore: 92,
      sources: [{ title: 'RFC 8446', uri: 'https://datatracker.ietf.org/doc/html/rfc8446' }],
      scheduleCadence: 'manual',
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(getDoc(reportRef));
  await assertFails(updateDoc(reportRef, { summary: 'Mutated' }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'researchReports', 'rep_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'researchReports', 'rep_p3_1')));
  await assertSucceeds(deleteDoc(reportRef));

  // Entity 9: KnowledgeNode (allowlisted update keys only)
  const nodeRef = doc(aliceDb, 'users', ALICE_UID, 'knowledgeNodes', 'kn_p3_1');
  await assertSucceeds(
    setDoc(nodeRef, {
      id: 'kn_p3_1',
      userId: ALICE_UID,
      label: 'ML-KEM-768',
      entityType: 'protocol',
      claim: 'NIST FIPS 203 lattice-based KEM.',
      sourceTitle: 'NIST FIPS 203',
      sourceUri: 'https://csrc.nist.gov',
      confidenceScore: 98,
      relations: [{ target: 'quantum-shield', type: 'used_by' }],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    updateDoc(nodeRef, {
      claim: 'NIST FIPS 203 standardized ML-KEM-768.',
      confidenceScore: 99,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(updateDoc(nodeRef, { label: 'Disallowed Label Edit', updatedAt: serverTimestamp() }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'knowledgeNodes', 'kn_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'knowledgeNodes', 'kn_p3_1')));
  await assertSucceeds(deleteDoc(nodeRef));

  // Entity 10: BehaviourInsight (immutable update: false)
  const insightRef = doc(aliceDb, 'users', ALICE_UID, 'behaviourInsights', 'bi_p3_1');
  await assertSucceeds(
    setDoc(insightRef, {
      id: 'bi_p3_1',
      userId: ALICE_UID,
      title: 'DNS Beaconing Baseline Normal',
      domain: 'network',
      severity: 'info',
      confidenceScore: 88,
      facts: ['NXDOMAIN ratio under 3%.'],
      predictions: ['Low risk of DGA activity.'],
      explanation: 'Observed passive DNS metrics remain within baseline thresholds.',
      sourceRefs: ['net_p3_1'],
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(getDoc(insightRef));
  await assertFails(updateDoc(insightRef, { severity: 'critical' }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'behaviourInsights', 'bi_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'behaviourInsights', 'bi_p3_1')));
  await assertSucceeds(deleteDoc(insightRef));
});

// ============================================================================
// Entities 11–13: GRI v0.5 (TechAnalysis, CveAdvisory, ResearchMonitor)
// ============================================================================
test('Entities 11–13 [GRI v0.5]: TechAnalysis, CveAdvisory, and ResearchMonitor enforcement', async () => {
  await seedAliceProfileAndConversation();
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();

  // Entity 11: TechAnalysis (immutable update: false)
  const techRef = doc(aliceDb, 'users', ALICE_UID, 'techAnalyses', 'ta_p3_1');
  await assertSucceeds(
    setDoc(techRef, {
      id: 'ta_p3_1',
      userId: ALICE_UID,
      target: 'example.com',
      category: 'server',
      title: 'Passive Server Header Audit',
      summary: 'HSTS and CSP headers present.',
      detectedTechnologies: ['nginx'],
      securityHeaders: ['strict-transport-security'],
      dnsSummary: ['A 93.184.216.34'],
      certSummary: ['DigiCert TLS'],
      sources: [{ title: 'HTTP HEAD', uri: 'https://example.com' }],
      confidenceScore: 91,
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(getDoc(techRef));
  await assertFails(updateDoc(techRef, { summary: 'Changed' }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'techAnalyses', 'ta_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'techAnalyses', 'ta_p3_1')));
  await assertSucceeds(deleteDoc(techRef));

  // Entity 12: CveAdvisory (immutable update: false, CVSS 0..10)
  const cveRef = doc(aliceDb, 'users', ALICE_UID, 'cveAdvisories', 'cve_p3_1');
  const validCve = {
    id: 'cve_p3_1',
    userId: ALICE_UID,
    cveId: 'CVE-2026-0001',
    title: 'Sample Advisory',
    vendorProduct: 'example-vendor/server',
    severity: 'high',
    cvssScore: 8.1,
    cisaKev: false,
    owaspCategory: 'A06:2021-Vulnerable Components',
    affectedVersions: '< 2.1.0',
    mitigation: 'Upgrade to >= 2.1.0.',
    sourceUri: 'https://nvd.nist.gov',
    publishedDate: '2026-01-15',
    createdAt: serverTimestamp(),
  };
  await assertFails(setDoc(cveRef, { ...validCve, cvssScore: 11.5 }));
  await assertSucceeds(setDoc(cveRef, validCve));
  await assertSucceeds(getDoc(cveRef));
  await assertFails(updateDoc(cveRef, { severity: 'low' }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'cveAdvisories', 'cve_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'cveAdvisories', 'cve_p3_1')));
  await assertSucceeds(deleteDoc(cveRef));

  // Entity 13: ResearchMonitor (bounded rateLimitPerHour 1..12, allowlisted updates)
  const monRef = doc(aliceDb, 'users', ALICE_UID, 'researchMonitors', 'mon_p3_1');
  const validMon = {
    id: 'mon_p3_1',
    userId: ALICE_UID,
    name: 'CVE Feed Watch',
    target: 'cisa-kev',
    monitorType: 'cve_advisory',
    cadence: 'daily',
    rateLimitPerHour: 4,
    sourcePolicy: 'official_advisories_only',
    enabled: true,
    lastRunSummary: 'Clean check',
    lastRunAtMs: Date.now(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  await assertFails(setDoc(monRef, { ...validMon, rateLimitPerHour: 50 }));
  await assertSucceeds(setDoc(monRef, validMon));
  await assertSucceeds(updateDoc(monRef, { enabled: false, updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(monRef, { target: 'hijacked', updatedAt: serverTimestamp() }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'researchMonitors', 'mon_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'researchMonitors', 'mon_p3_1')));
  await assertSucceeds(deleteDoc(monRef));
});

// ============================================================================
// Entity 14: SentinelHeartbeat (/users/{userId}/sentinelHeartbeats/{heartbeatId})
// ============================================================================
test('Entity 14 [SentinelHeartbeat]: bounded telemetry metrics, immutable updates, and tenant isolation', async () => {
  await seedAliceProfileAndConversation();
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();

  const hbRef = doc(aliceDb, 'users', ALICE_UID, 'sentinelHeartbeats', 'hb_p3_1');
  const validHb = {
    id: 'hb_p3_1',
    userId: ALICE_UID,
    agentId: 'srv-node-01',
    hostname: 'sentinel-prod-01',
    region: 'asia-southeast1',
    health: 'healthy',
    cpuPercent: 28,
    ramPercent: 54,
    diskPercent: 41,
    loadAvg1: 0.72,
    latencyMs: 34,
    dataOrigin: 'real_telemetry',
    observedAt: serverTimestamp(),
  };

  await assertFails(setDoc(hbRef, { ...validHb, cpuPercent: 140 }));
  await assertSucceeds(setDoc(hbRef, validHb));
  await assertSucceeds(getDoc(hbRef));
  await assertFails(updateDoc(hbRef, { health: 'critical' }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'sentinelHeartbeats', 'hb_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'sentinelHeartbeats', 'hb_p3_1')));
  await assertSucceeds(deleteDoc(hbRef));
});

// ============================================================================
// Entity 15: KaggleRun (/kaggle_runs/{runId}) — Top-Level Owner-Isolated Collection
// ============================================================================
test('Entity 15 [KaggleRun]: top-level owner isolation, filtered list enforcement, immutability, and admin/attacker rejection', async () => {
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();
  const unauthDb = asUnauthenticated();

  const runId = 'krun_p3_1';
  const ref = doc(aliceDb, 'kaggle_runs', runId);
  const validRun = {
    runId,
    ownerUid: ALICE_UID,
    tenantId: 'tenant-alice',
    experimentName: 'GOD-X Defensive Classifier',
    notebookSlug: 'godx/defensive-v1',
    modelName: 'qwen2.5-3b-qlora',
    framework: 'PyTorch',
    status: 'completed',
    datasetProvenance: {
      datasetRef: 'godx/defensive-v0.2',
      version: '1.0.0',
      sourceUrl: 'https://www.kaggle.com/datasets/godx/defensive-v0.2',
      checksumSha256: 'a'.repeat(64),
      license: 'Apache-2.0',
    },
    metrics: { accuracy: 0.94, f1: 0.92 },
    resultSummary: 'Verified Kaggle run record.',
    runTimestamp: new Date().toISOString(),
    sourceChannel: 'kaggle_webhook_staged',
    createdAt: serverTimestamp(),
  };

  // Unverified user & spoofed ownerUid rejected
  await assertFails(setDoc(doc(asUnverifiedAlice(), 'kaggle_runs', runId), validRun));
  await assertFails(
    setDoc(doc(aliceDb, 'kaggle_runs', 'krun_spoof'), {
      ...validRun,
      runId: 'krun_spoof',
      ownerUid: BOB_UID,
    })
  );

  // Valid create, get, and owner-filtered list succeed
  await assertSucceeds(setDoc(ref, validRun));
  await assertSucceeds(getDoc(ref));
  await assertSucceeds(
    getDocs(query(collection(aliceDb, 'kaggle_runs'), where('ownerUid', '==', ALICE_UID)))
  );

  // Unfiltered collection scraping MUST fail
  await assertFails(getDocs(collection(aliceDb, 'kaggle_runs')));
  await assertFails(getDocs(collection(bobDb, 'kaggle_runs')));
  await assertFails(getDocs(collection(adminDb, 'kaggle_runs')));
  await assertFails(getDocs(collection(unauthDb, 'kaggle_runs')));

  // Cross-tenant & admin-claim reads/deletes denied; update immutable
  await assertFails(getDoc(doc(bobDb, 'kaggle_runs', runId)));
  await assertFails(getDoc(doc(adminDb, 'kaggle_runs', runId)));
  await assertFails(updateDoc(ref, { status: 'failed' }));
  await assertFails(deleteDoc(doc(bobDb, 'kaggle_runs', runId)));
  await assertFails(deleteDoc(doc(adminDb, 'kaggle_runs', runId)));

  // Owner delete succeeds
  await assertSucceeds(deleteDoc(ref));
});

// ============================================================================
// Entities 16 & 17: Autonomous Discovery Engine (DiscoveredAsset, DiscoveryRun)
// ============================================================================
test('Entities 16 & 17 [Discovery]: DiscoveredAsset lifecycle updates and immutable DiscoveryRun enforcement', async () => {
  await seedAliceProfileAndConversation();
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();

  // Entity 16: DiscoveredAsset
  const assetRef = doc(aliceDb, 'users', ALICE_UID, 'discoveredAssets', 'disc_p3_1');
  const nowIso = new Date().toISOString();
  await assertSucceeds(
    setDoc(assetRef, {
      id: 'disc_p3_1',
      userId: ALICE_UID,
      hostname: 'api.example.org',
      domain: 'example.org',
      category: 'web_server',
      lifecycleState: 'DISCOVERED',
      publicDnsRecords: ['A 93.184.216.34'],
      observedTechnologies: ['TLS 1.3'],
      source: 'public_dns_ct',
      sourceProvenance: 'Public DNS + CT logs',
      confidenceScore: 86,
      confidenceExplanation: 'Verified via DNS A record and CT log entry.',
      ownershipVerified: false,
      deploymentAuthorized: false,
      enrolledAgentId: '',
      heartbeatVerified: false,
      relationships: [],
      riskNotes: [],
      firstDiscoveredAt: nowIso,
      lastSeenAt: nowIso,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    updateDoc(assetRef, { lifecycleState: 'OWNERSHIP_UNVERIFIED', updatedAt: serverTimestamp() })
  );
  await assertFails(
    updateDoc(assetRef, { lifecycleState: 'INVALID_STATE', updatedAt: serverTimestamp() })
  );
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'discoveredAssets', 'disc_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'discoveredAssets', 'disc_p3_1')));
  await assertSucceeds(deleteDoc(assetRef));

  // Entity 17: DiscoveryRun (immutable update: false)
  const runRef = doc(aliceDb, 'users', ALICE_UID, 'discoveryRuns', 'drun_p3_1');
  await assertSucceeds(
    setDoc(runRef, {
      id: 'drun_p3_1',
      userId: ALICE_UID,
      scopeTarget: 'example.org',
      scopeType: 'public_domain',
      status: 'completed',
      assetsDiscovered: 3,
      assetsDeduplicated: 1,
      summary: 'Completed passive discovery run.',
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(getDoc(runRef));
  await assertFails(updateDoc(runRef, { status: 'failed' }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'discoveryRuns', 'drun_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'discoveryRuns', 'drun_p3_1')));
  await assertSucceeds(deleteDoc(runRef));
});

// ============================================================================
// Entities 18–22: Multi-Agent & External Connectors (AgentRegistryConfig, AgentMission,
//                 AgentTaskOutput, AgentApproval, ExternalConnectorConfig)
// ============================================================================
test('Entities 18–22 [Multi-Agent & Connectors]: strict governance, built-in agent delete lock, and connector status lock', async () => {
  await seedAliceProfileAndConversation();
  const aliceDb = asAlice();
  const bobDb = asBobAttacker();
  const adminDb = asOtherAdmin();

  // Entity 18: AgentRegistryConfig (built-in cannot be deleted; custom can; isCustom immutable)
  const builtinAgentRef = doc(aliceDb, 'users', ALICE_UID, 'agentConfigs', 'agent_builtin_1');
  const customAgentRef = doc(aliceDb, 'users', ALICE_UID, 'agentConfigs', 'agent_custom_1');
  const baseAgent = {
    userId: ALICE_UID,
    name: 'SOC Analyst',
    role: 'Defensive SOC triage specialist',
    category: 'defense',
    enabled: true,
    tokenBudget: 4000,
    timeoutMs: 30000,
    toolPermissions: ['read_alerts'],
    systemInstructions: 'Analyze defensive alerts accurately.',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  await assertSucceeds(
    setDoc(builtinAgentRef, { ...baseAgent, id: 'agent_builtin_1', agentId: 'agent_builtin_1', isCustom: false })
  );
  await assertSucceeds(
    setDoc(customAgentRef, { ...baseAgent, id: 'agent_custom_1', agentId: 'agent_custom_1', isCustom: true })
  );
  await assertSucceeds(updateDoc(builtinAgentRef, { enabled: false, updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(builtinAgentRef, { isCustom: true, updatedAt: serverTimestamp() }));
  await assertFails(deleteDoc(builtinAgentRef)); // Built-in agent deletion MUST fail!
  await assertSucceeds(deleteDoc(customAgentRef)); // Custom agent deletion succeeds
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'agentConfigs', 'agent_builtin_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'agentConfigs', 'agent_builtin_1')));

  // Entity 19: AgentMission (update restricted to status + updatedAt)
  const missionRef = doc(aliceDb, 'users', ALICE_UID, 'agentMissions', 'mis_p3_1');
  await assertSucceeds(
    setDoc(missionRef, {
      id: 'mis_p3_1',
      userId: ALICE_UID,
      objective: 'Evaluate network segmentation posture.',
      targetScope: 'authorized-lab',
      authorizedScopeConfirmed: true,
      status: 'running',
      selectedAgents: ['agent_builtin_1'],
      unifiedAnswer: '',
      executiveSummary: 'In progress.',
      verifiedFactsCount: 2,
      hypothesesCount: 1,
      contradictionsCount: 0,
      overallConfidence: 84,
      estimatedTokensUsed: 1200,
      elapsedMs: 1450,
      stepsExecuted: 2,
      modelUsed: 'gemini-4-hydrogen',
      knowledgeRelationships: [],
      timelineSummary: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(updateDoc(missionRef, { status: 'completed', updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(missionRef, { objective: 'Mutated objective', updatedAt: serverTimestamp() }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'agentMissions', 'mis_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'agentMissions', 'mis_p3_1')));
  await assertSucceeds(deleteDoc(missionRef));

  // Entity 20: AgentTaskOutput (immutable update: false)
  const outputRef = doc(aliceDb, 'users', ALICE_UID, 'agentOutputs', 'out_p3_1');
  await assertSucceeds(
    setDoc(outputRef, {
      id: 'out_p3_1',
      userId: ALICE_UID,
      missionId: 'mis_p3_1',
      taskId: 'subtask_1',
      agentId: 'agent_builtin_1',
      agentName: 'SOC Analyst',
      status: 'completed',
      delegatedBy: 'god_commander',
      delegationDepth: 1,
      durationMs: 920,
      estimatedTokens: 640,
      summary: 'Segmentation checks completed with verified evidence.',
      verifiedEvidence: [{ fact: 'No flat lateral route observed.' }],
      hypotheses: [],
      contradictions: [],
      uncertainties: [],
      recommendedNextSteps: ['Monitor east-west flows.'],
      confidenceScore: 90,
      toolsUsed: ['read_alerts'],
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(getDoc(outputRef));
  await assertFails(updateDoc(outputRef, { summary: 'Tampered output' }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'agentOutputs', 'out_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'agentOutputs', 'out_p3_1')));
  await assertSucceeds(deleteDoc(outputRef));

  // Entity 21: AgentApproval (update restricted to status + updatedAt)
  const approvalRef = doc(aliceDb, 'users', ALICE_UID, 'agentApprovals', 'appr_p3_1');
  await assertSucceeds(
    setDoc(approvalRef, {
      id: 'appr_p3_1',
      userId: ALICE_UID,
      missionId: 'mis_p3_1',
      agentId: 'agent_builtin_1',
      operationSummary: 'Run passive header probe on authorized domain.',
      targetScope: 'authorized-lab',
      status: 'pending',
      riskLevel: 'medium',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(updateDoc(approvalRef, { status: 'approved', updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(approvalRef, { riskLevel: 'high', updatedAt: serverTimestamp() }));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'agentApprovals', 'appr_p3_1')));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'agentApprovals', 'appr_p3_1')));
  await assertSucceeds(deleteDoc(approvalRef));

  // Entity 22: ExternalConnectorConfig (strict status NOT_CONNECTED|REVOKED, docId==connectorId, delete: false)
  const connId = 'kali_linux_connector';
  const connRef = doc(aliceDb, 'users', ALICE_UID, 'externalConnectors', connId);
  const validConn = {
    id: connId,
    userId: ALICE_UID,
    connectorId: connId,
    status: 'NOT_CONNECTED',
    endpointUrl: '',
    authMode: 'mTLS + OIDC',
    scopeAllowlist: ['10.0.0.0/24'],
    humanApprovalRequired: true,
    lastHealthCheckAt: '',
    lastHealthSummary: 'Not deployed',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  // Forged CONNECTED status or mismatched docId rejected
  await assertFails(setDoc(connRef, { ...validConn, status: 'CONNECTED' }));
  await assertFails(
    setDoc(doc(aliceDb, 'users', ALICE_UID, 'externalConnectors', 'artex_connector'), {
      ...validConn,
      id: 'artex_connector',
      connectorId: 'kali_linux_connector',
    })
  );

  // Valid create, get, and transition to REVOKED succeed
  await assertSucceeds(setDoc(connRef, validConn));
  await assertSucceeds(getDoc(connRef));
  await assertSucceeds(
    updateDoc(connRef, {
      status: 'REVOKED',
      lastHealthCheckAt: new Date().toISOString(),
      lastHealthSummary: 'Operator revoked connector policy.',
      updatedAt: serverTimestamp(),
    })
  );

  // Delete denied; cross-tenant & admin-claim denied
  await assertFails(deleteDoc(connRef));
  await assertFails(getDoc(doc(bobDb, 'users', ALICE_UID, 'externalConnectors', connId)));
  await assertFails(getDoc(doc(adminDb, 'users', ALICE_UID, 'externalConnectors', connId)));
});

// ============================================================================
// Global Default-Deny Safety Net (Unknown Collections / Paths)
// ============================================================================
test('Firestore Rules [Default-Deny]: unknown collections and subcollections are rejected for all roles including admin claims', async () => {
  await seedAliceProfileAndConversation();
  for (const ctxDb of [asUnauthenticated(), asAlice(), asBobAttacker(), asOtherAdmin()]) {
    await assertFails(getDoc(doc(ctxDb, 'global_secrets', 'master')));
    await assertFails(setDoc(doc(ctxDb, 'global_secrets', 'master'), { leaked: true }));
    await assertFails(
      getDoc(doc(ctxDb, 'users', ALICE_UID, 'unmappedCollection', 'doc1'))
    );
    await assertFails(
      setDoc(doc(ctxDb, 'users', ALICE_UID, 'unmappedCollection', 'doc1'), { test: true })
    );
  }
});
