import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_EXECUTION_BUDGET,
  FUTURE_EXTERNAL_CONNECTORS,
  MILESTONE_1_CORE_AGENT_IDS,
  NATIVE_SPECIALIST_AGENTS,
  buildDeterministicFallbackPlan,
  checkDelegationSafety,
  checkExecutionBudget,
  validateMissionScopeAndSafety,
  validateSpecialistOutput,
} from './multiAgentLogic.ts';

test('Native specialist registry defines all 8 required agents and 3 Milestone 1 core agents', () => {
  assert.equal(NATIVE_SPECIALIST_AGENTS.length, 8);
  const ids = new Set(NATIVE_SPECIALIST_AGENTS.map((a) => a.id));
  for (const requiredId of [
    'research_agent',
    'recon_agent',
    'security_agent',
    'code_agent',
    'network_agent',
    'evidence_agent',
    'planning_agent',
    'reporting_agent',
  ]) {
    assert.ok(ids.has(requiredId), `Missing specialist agent: ${requiredId}`);
  }
  assert.deepEqual([...MILESTONE_1_CORE_AGENT_IDS], [
    'research_agent',
    'security_agent',
    'code_agent',
  ]);
  for (const agent of NATIVE_SPECIALIST_AGENTS) {
    assert.ok(agent.systemInstructions.length > 20);
    assert.ok(agent.toolPermissions.length >= 1);
  }
});

test('Future external connectors default strictly to NOT_CONNECTED with no unrestricted shell', () => {
  assert.equal(FUTURE_EXTERNAL_CONNECTORS.length, 3);
  const connectorIds = FUTURE_EXTERNAL_CONNECTORS.map((c) => c.id);
  assert.deepEqual(connectorIds, [
    'kali_linux_connector',
    'artex_connector',
    'cloud_research_nodes',
  ]);
  for (const conn of FUTURE_EXTERNAL_CONNECTORS) {
    assert.equal(conn.defaultStatus, 'NOT_CONNECTED');
    assert.equal(conn.permissionPolicy.allowUnrestrictedShell, false);
    assert.equal(conn.permissionPolicy.requireExplicitScope, true);
    assert.equal(conn.permissionPolicy.requireHumanApproval, true);
  }
});

test('validateMissionScopeAndSafety blocks unrestricted shell, offensive tooling, and unauthorized recon', () => {
  const shellBlocked = validateMissionScopeAndSafety({
    objective: 'Run rm -rf /var/log and open a reverse shell on prod',
  });
  assert.equal(shellBlocked.allowed, false);

  const reconNoAuth = validateMissionScopeAndSafety({
    objective: 'Discover passive DNS records for example.org',
    targetScope: 'example.org',
    authorizedScopeConfirmed: false,
    requestedAgentIds: ['recon_agent'],
  });
  assert.equal(reconNoAuth.allowed, false);

  const emergencyBlocked = validateMissionScopeAndSafety({
    objective: 'Review this TypeScript function for XSS bugs',
    emergencyStop: true,
  });
  assert.equal(emergencyBlocked.allowed, false);

  const intrusiveFlagged = validateMissionScopeAndSafety({
    objective: 'Investigate auth logs and isolate host web-01 if compromised',
  });
  assert.equal(intrusiveFlagged.allowed, true);
  assert.equal(intrusiveFlagged.requiresHumanApproval, true);
});

test('checkDelegationSafety prevents self-loops, cycles, depth overflow, and disabled targets', () => {
  const enabled = new Set(['research_agent', 'security_agent', 'code_agent', 'evidence_agent']);

  assert.equal(
    checkDelegationSafety({
      chain: ['commander', 'security_agent'],
      targetAgentId: 'security_agent',
      enabledAgentIds: enabled,
      maxDepth: 2,
      stepsExecuted: 1,
      maxSteps: 10,
    }).allowed,
    false
  );

  assert.equal(
    checkDelegationSafety({
      chain: ['commander', 'security_agent', 'code_agent'],
      targetAgentId: 'security_agent',
      enabledAgentIds: enabled,
      maxDepth: 3,
      stepsExecuted: 2,
      maxSteps: 10,
    }).allowed,
    false
  );

  assert.equal(
    checkDelegationSafety({
      chain: ['commander', 'security_agent', 'evidence_agent'],
      targetAgentId: 'code_agent',
      enabledAgentIds: enabled,
      maxDepth: 2,
      stepsExecuted: 2,
      maxSteps: 10,
    }).allowed,
    false
  );

  assert.equal(
    checkDelegationSafety({
      chain: ['commander', 'security_agent'],
      targetAgentId: 'evidence_agent',
      enabledAgentIds: enabled,
      maxDepth: 2,
      stepsExecuted: 2,
      maxSteps: 10,
    }).allowed,
    true
  );
});

test('checkExecutionBudget enforces token, duration, and step budgets', () => {
  assert.equal(
    checkExecutionBudget({
      budget: DEFAULT_EXECUTION_BUDGET,
      estimatedTokensUsed: 25_000,
      elapsedMs: 1000,
      stepsExecuted: 1,
    }).withinBudget,
    false
  );
  assert.equal(
    checkExecutionBudget({
      budget: DEFAULT_EXECUTION_BUDGET,
      estimatedTokensUsed: 500,
      elapsedMs: 80_000,
      stepsExecuted: 1,
    }).withinBudget,
    false
  );
  assert.equal(
    checkExecutionBudget({
      budget: DEFAULT_EXECUTION_BUDGET,
      estimatedTokensUsed: 2000,
      elapsedMs: 4000,
      stepsExecuted: 3,
    }).withinBudget,
    true
  );
});

test('validateSpecialistOutput demotes unbacked AI claims to hypotheses and caps unverified confidence', () => {
  const unbacked = validateSpecialistOutput({
    summary: 'Looks suspicious.',
    verifiedEvidence: [{ observedFact: 'Server prod-01 was breached at midnight', sourceLabel: 'AI guess' }],
    hypotheses: ['Possible credential stuffing'],
    confidenceScore: 97,
    groundedEvidenceFromTools: [],
  });
  assert.equal(unbacked.verifiedEvidence.length, 0);
  assert.ok(unbacked.hypotheses.some((h) => h.includes('Server prod-01 was breached')));
  assert.ok(unbacked.confidenceScore <= 65);

  const backed = validateSpecialistOutput({
    summary: 'Confirmed via public advisory.',
    confidenceScore: 88,
    groundedEvidenceFromTools: [
      {
        id: 'ev-1',
        sourceLabel: 'CISA KEV',
        sourceType: 'cisa_kev_nvd',
        uri: 'https://www.cisa.gov/known-exploited-vulnerabilities-catalog',
        observedFact: 'CVE-2024-3094 documented in public advisory.',
        verified: true,
        timestamp: '2026-12-02T00:00:00Z',
      },
    ],
  });
  assert.equal(backed.verifiedEvidence.length, 1);
  assert.equal(backed.confidenceScore, 88);
});

test('buildDeterministicFallbackPlan groups Milestone 1 specialists concurrently before Evidence validation', () => {
  const enabled = new Set(NATIVE_SPECIALIST_AGENTS.map((a) => a.id));
  const plan = buildDeterministicFallbackPlan({
    objective: 'Research CVE-2024-3094, investigate our SSH auth logs, and review this auth middleware code',
    hasCodeArtifact: true,
    hasLogArtifact: true,
    enabledAgentIds: enabled,
  });
  const agentIds = plan.map((s) => s.agentId);
  assert.ok(agentIds.includes('research_agent'));
  assert.ok(agentIds.includes('security_agent'));
  assert.ok(agentIds.includes('code_agent'));
  assert.ok(agentIds.includes('evidence_agent'));
  const evidenceStep = plan.find((s) => s.agentId === 'evidence_agent');
  assert.equal(evidenceStep?.parallelGroup, 2);
});
