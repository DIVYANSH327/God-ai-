import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  DiagnosticReport,
  ExecutionReport,
  HealthReport,
  InstallationInventory,
  RemediationAction,
  RepairPlan,
  ServerAdapter,
  ServerTarget,
} from '../serverAdapters/adapterTypes.ts';
import { DockerServerAdapter } from '../serverAdapters/dockerServerAdapter.ts';
import { FutureCloudServerAdapter } from '../serverAdapters/futureCloudAdapter.ts';
import { LocalServerAdapter } from '../serverAdapters/localServerAdapter.ts';
import { SshServerAdapter } from '../serverAdapters/sshServerAdapter.ts';
import { ServerTargetRegistry } from '../serverAdapters/targetRegistry.ts';
import http from 'node:http';
import express from 'express';
import type { AuthMiddleware, AuthenticatedRequest } from '../authMiddleware.ts';
import { InstallerEngine } from '../installer/InstallerEngine.ts';
import { createInstallerRouter } from '../installer/installerRoutes.ts';
import { RemediationExecutor } from './RemediationExecutor.ts';
import { createServerIntelligenceRouters } from './repairRoutes.ts';
import { RepairPolicyEngine } from './RepairPolicyEngine.ts';
import { RootCauseAnalyzer } from './RootCauseAnalyzer.ts';
import { validateRemediationActionSchema } from './repairTypes.ts';

function makeBaseDiagReport(overrides?: {
  inventory?: Partial<InstallationInventory>;
  health?: Partial<HealthReport>;
  logExcerpt?: string[];
  logAvailable?: boolean;
}): DiagnosticReport {
  return {
    id: 'diag-test-1',
    targetId: 'srv-test',
    application: 'god-x',
    collectedAtIso: new Date().toISOString(),
    capabilities: {
      os: 'linux',
      architecture: 'x64',
      runtimeVersions: { node: '22.14.0' },
      packageManagers: ['npm'],
      availablePorts: [3000],
      dockerAvailable: false,
      serviceManagers: ['systemd'],
      supported: true,
    },
    inventory: {
      targetId: 'srv-test',
      application: 'god-x',
      installPath: '/tmp/godx-test',
      state: 'degraded',
      installedVersion: '0.1.0',
      supportedVersionRange: '>=22.13.0',
      detectedFiles: ['package.json', 'server.ts', 'index.html'],
      missingFiles: [],
      missingDependencies: [],
      incompatibleRuntimes: [],
      configValid: true,
      configIssues: [],
      healthRouteDefined: true,
      portListening: false,
      healthStatus: 'unreachable',
      inspectedAtIso: new Date().toISOString(),
      ...overrides?.inventory,
    },
    health: {
      targetId: 'srv-test',
      application: 'god-x',
      url: 'http://127.0.0.1:3000/api/health',
      checkedAtIso: new Date().toISOString(),
      processAlive: false,
      portListening: false,
      healthy: false,
      statusCode: null,
      latencyMs: 0,
      error: 'ECONNREFUSED',
      ...overrides?.health,
    },
    logExcerpt: overrides?.logExcerpt ?? ['[GOD-X] Booting server...'],
    logAvailable: overrides?.logAvailable ?? true,
    findings: [],
  };
}

test('RootCauseAnalyzer detects all 8 required diagnostic failure modes accurately', () => {
  const analyzer = new RootCauseAnalyzer();

  // 1. Service not running
  const notRunning = analyzer.analyze(makeBaseDiagReport());
  assert.ok(notRunning.some((f) => f.component === 'service-process'));

  // 2. Process exits immediately
  const earlyExit = analyzer.analyze(
    makeBaseDiagReport({
      logExcerpt: ['[GOD-X CLI] Server process exited (pid=21204, code=42, signal=null)'],
      health: { error: 'GOD-X server exited prematurely (code=42, signal=null)' },
    })
  );
  assert.ok(earlyExit.some((f) => f.component === 'process-lifecycle' && f.title.includes('42')));

  // 3. Port conflict
  const portConflict = analyzer.analyze(
    makeBaseDiagReport({
      health: { portListening: true, healthy: false, error: 'listen EADDRINUSE: address already in use 127.0.0.1:3000' },
    })
  );
  assert.ok(portConflict.some((f) => f.component === 'network-port'));

  // 4. Invalid configuration
  const invalidConfig = analyzer.analyze(
    makeBaseDiagReport({
      inventory: { configValid: false, configIssues: ['Invalid PORT "abc"'] },
    })
  );
  assert.ok(invalidConfig.some((f) => f.component === 'configuration'));

  // 5. Missing health route
  const missingHealthRoute = analyzer.analyze(
    makeBaseDiagReport({
      inventory: { healthRouteDefined: false },
    })
  );
  assert.ok(missingHealthRoute.some((f) => f.component === 'http-router'));

  // 6. Health-check timeout
  const healthTimeout = analyzer.analyze(
    makeBaseDiagReport({
      health: { processAlive: true, error: 'Health check timed out after 45.0s (ETIMEDOUT)' },
    })
  );
  assert.ok(healthTimeout.some((f) => f.component === 'health-check'));

  // 7. Dependency failure
  const depFailure = analyzer.analyze(
    makeBaseDiagReport({
      inventory: { missingDependencies: ['express', 'tsx'] },
    })
  );
  assert.ok(depFailure.some((f) => f.component === 'dependencies' && f.title.includes('express')));

  // 8. Empty or unavailable log file
  const emptyLog = analyzer.analyze(
    makeBaseDiagReport({
      logExcerpt: [],
      logAvailable: false,
    })
  );
  assert.ok(emptyLog.some((f) => f.component === 'runtime-logs'));
});

test('RepairPolicyEngine rejects unauthorized targets, invalid AI actions, free-form commands, disallowed paths, and unapproved mutations', () => {
  const policy = new RepairPolicyEngine();
  const allowedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-pol-'));
  try {
    const authTarget: ServerTarget = {
      id: 'srv-auth',
      name: 'Authorized Host',
      platform: 'linux',
      connectionType: 'local',
      authorized: true,
      allowedPaths: [allowedDir],
    };
    const unauthTarget: ServerTarget = { ...authTarget, id: 'srv-unauth', authorized: false };

    // Unauthorized target rejected
    const rUnauth = policy.evaluateAction({
      target: unauthTarget,
      action: {
        id: 'act-1',
        type: 'create-directory',
        risk: 'low',
        targetId: 'srv-unauth',
        description: 'Create log dir',
        reason: 'Need log dir',
        reversible: true,
        requiresApproval: false,
        parameters: { path: path.join(allowedDir, 'logs') },
      },
      approvedByHuman: true,
    });
    assert.equal(rUnauth.allowed, false);
    assert.ok(rUnauth.reasons[0].includes('not authorized'));

    // Unknown AI action type & free-form command rejected
    const badSchema = validateRemediationActionSchema({
      id: 'act-bad',
      type: 'run-shell',
      risk: 'low',
      targetId: 'srv-auth',
      description: 'Run arbitrary command',
      reason: 'bad',
      reversible: false,
      requiresApproval: false,
      command: 'rm -rf /',
      parameters: { command: 'rm -rf /' },
    });
    assert.equal(badSchema.valid, false);
    assert.ok(badSchema.errors.some((e) => e.includes('Unknown or unsupported action type')));
    assert.ok(badSchema.errors.some((e) => e.includes('Forbidden free-form execution parameter')));

    // Disallowed path outside target.allowedPaths rejected
    const rPath = policy.evaluateAction({
      target: authTarget,
      action: {
        id: 'act-escape',
        type: 'create-directory',
        risk: 'low',
        targetId: 'srv-auth',
        description: 'Escape directory',
        reason: 'Escape test',
        reversible: true,
        requiresApproval: false,
        parameters: { path: path.resolve(allowedDir, '..', 'outside-escape') },
      },
      approvedByHuman: true,
    });
    assert.equal(rPath.allowed, false);
    assert.ok(rPath.reasons[0].includes('outside approved directories'));

    // Mode 1 (Diagnose Only) blocks even low-risk actions
    policy.updatePolicy({
      targetId: 'srv-auth',
      mode: 'diagnose-only',
      enabled: true,
      paused: false,
      updatedBy: 'admin',
    });
    const rDiagOnly = policy.evaluateAction({
      target: authTarget,
      action: {
        id: 'act-dir',
        type: 'create-directory',
        risk: 'low',
        targetId: 'srv-auth',
        description: 'Create runtime dir',
        reason: 'Logging',
        reversible: true,
        requiresApproval: false,
        parameters: { path: path.join(allowedDir, 'runtime') },
      },
      approvedByHuman: true,
    });
    assert.equal(rDiagOnly.allowed, false);
    assert.ok(rDiagOnly.reasons[0].includes('Diagnose Only'));

    // Mode 2 (Assisted Repair) requires explicit approval
    policy.updatePolicy({
      targetId: 'srv-auth',
      mode: 'assisted-repair',
      enabled: true,
      paused: false,
      updatedBy: 'admin',
    });
    const rNeedApproval = policy.evaluateAction({
      target: authTarget,
      action: {
        id: 'act-dir',
        type: 'create-directory',
        risk: 'low',
        targetId: 'srv-auth',
        description: 'Create runtime dir',
        reason: 'Logging',
        reversible: true,
        requiresApproval: false,
        parameters: { path: path.join(allowedDir, 'runtime') },
      },
      approvedByHuman: false,
    });
    assert.equal(rNeedApproval.allowed, false);
    assert.equal(rNeedApproval.requiresHumanApproval, true);

    // Mode 3 (Approved Safe Auto-Repair) permits low-risk safe actions, still blocks medium/high unapproved actions
    policy.updatePolicy({
      targetId: 'srv-auth',
      mode: 'approved-safe-auto-repair',
      enabled: true,
      paused: false,
      allowedSafeActionTypes: ['create-directory', 'verify-dependency', 'run-health-check'],
      updatedBy: 'admin',
    });
    const rAutoSafe = policy.evaluateAction({
      target: authTarget,
      action: {
        id: 'act-dir',
        type: 'create-directory',
        risk: 'low',
        targetId: 'srv-auth',
        description: 'Create runtime dir',
        reason: 'Logging',
        reversible: true,
        requiresApproval: false,
        parameters: { path: path.join(allowedDir, 'runtime') },
      },
      approvedByHuman: false,
    });
    assert.equal(rAutoSafe.allowed, true);

    const rAutoHigh = policy.evaluateAction({
      target: authTarget,
      action: {
        id: 'act-restart',
        type: 'restart-service',
        risk: 'medium',
        targetId: 'srv-auth',
        description: 'Restart production service',
        reason: 'Unhealthy',
        reversible: true,
        requiresApproval: true,
        parameters: { application: 'god-x' },
      },
      approvedByHuman: false,
    });
    assert.equal(rAutoHigh.allowed, false);
  } finally {
    fs.rmSync(allowedDir, { recursive: true, force: true });
  }
});

test('RemediationExecutor executes safe repair, handles rollback, refuses false success, and prevents duplicate concurrent jobs', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-rep-exec-'));
  const envFile = path.join(workDir, '.env');
  fs.writeFileSync(envFile, 'HOST=invalid-host\nUSER_SECRET=preserve-this\n', 'utf8');

  try {
    let simulateHealthy = true;
    let slowDelayMs = 0;

    const localAdapter = new LocalServerAdapter({ platformOverride: 'linux', projectRoot: workDir });
    const wrappedAdapter: ServerAdapter = {
      platform: 'linux',
      connectionType: 'local',
      detect: (t) => localAdapter.detect(t),
      inspect: (t, app) => localAdapter.inspect(t, app),
      install: (t, p) => localAdapter.install(t, p),
      diagnose: async (t, app) => ({
        ...makeBaseDiagReport({
          inventory: { installPath: workDir, configValid: false, configIssues: ['Invalid HOST'] },
          health: {
            healthy: simulateHealthy,
            processAlive: simulateHealthy,
            portListening: simulateHealthy,
            statusCode: simulateHealthy ? 200 : null,
            error: simulateHealthy ? undefined : 'ECONNREFUSED',
          },
        }),
        targetId: t.id,
        application: app,
      }),
      healthCheck: async (t, app) => ({
        targetId: t.id,
        application: app,
        url: 'http://127.0.0.1:3000/api/health',
        checkedAtIso: new Date().toISOString(),
        processAlive: simulateHealthy,
        portListening: simulateHealthy,
        healthy: simulateHealthy,
        statusCode: simulateHealthy ? 200 : null,
        latencyMs: 4,
        responseStatus: simulateHealthy ? 'ready' : undefined,
        error: simulateHealthy ? undefined : 'ECONNREFUSED',
      }),
      executeRemediation: async (t, action): Promise<ExecutionReport> => {
        if (slowDelayMs > 0) {
          await new Promise((r) => setTimeout(r, slowDelayMs));
        }
        return localAdapter.executeRemediation(t, action);
      },
    };

    const registry = new ServerTargetRegistry({
      projectRoot: workDir,
      customAdapters: { 'linux:local': wrappedAdapter },
    });
    const target = registry.registerTarget({
      id: 'srv-exec',
      name: 'Exec Test Server',
      platform: 'linux',
      connectionType: 'local',
      authorized: true,
      allowedPaths: [workDir],
    });

    // AI generator returns invalid action mixed with valid summary — invalid action must be dropped safely
    const executor = new RemediationExecutor(registry, {
      generateText: async () =>
        JSON.stringify({
          summary: 'AI diagnosed malformed HOST in .env',
          actions: [
            {
              id: 'ai-bad-cmd',
              type: 'restart-service',
              risk: 'low',
              targetId: 'srv-exec',
              description: 'Sneaky shell',
              reason: 'test',
              reversible: true,
              requiresApproval: false,
              parameters: { command: 'whoami' },
            },
          ],
        }),
    });

    // 1. Safe repair succeeds after explicit approval and creates rollback snapshot
    const { plan } = await executor.diagnoseTarget({
      targetId: target.id,
      actor: 'operator@example.com',
    });
    assert.equal(plan.source, 'ai-assisted');
    assert.equal(plan.actions.some((a) => a.id === 'ai-bad-cmd'), false);
    assert.ok(plan.actions.some((a) => a.type === 'repair-configuration'));

    // Unapproved execution fails closed
    await assert.rejects(
      () => executor.executePlan({ planId: plan.id, actor: 'operator@example.com' }),
      /requires explicit human approval/
    );

    executor.approvePlan({ planId: plan.id, actor: 'operator@example.com' });
    const verifiedJob = await executor.executePlan({ planId: plan.id, actor: 'operator@example.com' });
    assert.equal(verifiedJob.status, 'verified');
    assert.ok(fs.readFileSync(envFile, 'utf8').includes('HOST=127.0.0.1'));
    assert.ok(fs.readFileSync(envFile, 'utf8').includes('USER_SECRET=preserve-this'));

    // 2. Rollback restores original .env cleanly
    const rb = executor.rollbackJob({ jobId: verifiedJob.id, actor: 'operator@example.com' });
    assert.equal(rb.ok, true);
    assert.ok(fs.readFileSync(envFile, 'utf8').includes('HOST=invalid-host'));
    assert.equal(rb.job?.status, 'rolled-back');

    // 3. Failed verification MUST NOT claim success
    simulateHealthy = false;
    const planFail: RepairPlan = {
      ...plan,
      id: 'repplan-fail-verify',
      actions: [
        {
          id: 'act-mkdir-only',
          type: 'create-directory',
          risk: 'low',
          targetId: target.id,
          description: 'Create scoped runtime directory',
          reason: 'Logging',
          reversible: true,
          requiresApproval: false,
          parameters: { path: path.join(workDir, 'logs-fail-test') },
        },
      ],
      approvedActionIds: ['act-mkdir-only'],
    };
    executor.saveCustomPlan(planFail);
    const failedJob = await executor.executePlan({
      planId: planFail.id,
      actor: 'operator@example.com',
      requireLiveHealth: true,
    });
    assert.equal(failedJob.status, 'failed');
    assert.equal(failedJob.verification?.verified, false);

    // 4. Duplicate concurrent repair jobs on the same target are rejected
    simulateHealthy = true;
    slowDelayMs = 150;
    const planConcurrent: RepairPlan = {
      ...planFail,
      id: 'repplan-concurrent',
      approvedActionIds: ['act-mkdir-only'],
    };
    executor.saveCustomPlan(planConcurrent);
    const firstPromise = executor.executePlan({ planId: planConcurrent.id, actor: 'op1' });
    await assert.rejects(
      () => executor.executePlan({ planId: planConcurrent.id, actor: 'op2' }),
      /already executing/
    );
    await firstPromise;

    // Verify audit trail captured entries cleanly
    assert.ok(executor.auditLog.list({ targetId: target.id }).length >= 3);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Platform adapters cover Windows local, Linux local, macOS local, SSH (mocked strict host-key), Docker (mocked), and honest Kubernetes stub', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-adapters-'));
  try {
    // 1. Windows, Linux, and macOS local adapters expose distinct platform service/package managers
    for (const plat of ['windows', 'linux', 'macos'] as const) {
      const adapter = new LocalServerAdapter({
        platformOverride: plat,
        projectRoot: tmpDir,
        spawnSyncFn: (() => ({ status: 1, stdout: '', stderr: '' })) as unknown as typeof import('node:child_process').spawnSync,
      });
      const caps = await adapter.detect({
        id: `local-${plat}`,
        name: `Local ${plat}`,
        platform: plat,
        connectionType: 'local',
        authorized: true,
        allowedPaths: [tmpDir],
      });
      assert.equal(caps.supported, true);
      assert.ok(caps.os.startsWith(plat));
      if (plat === 'windows') assert.ok(caps.serviceManagers.includes('windows-service-control'));
      if (plat === 'linux') assert.ok(caps.serviceManagers.includes('systemd'));
      if (plat === 'macos') assert.ok(caps.serviceManagers.includes('launchd'));
    }

    // 2. SSH adapter (mocked executor — never connects to external network) enforces StrictHostKeyChecking=yes
    const capturedSshArgs: string[][] = [];
    const sshAdapter = new SshServerAdapter({
      executor: async (args) => {
        capturedSshArgs.push(args);
        if (args.includes('uname')) return { exitCode: 0, stdout: 'Linux 6.8.0 x86_64\n', stderr: '' };
        if (args.includes('node')) return { exitCode: 0, stdout: 'v22.14.0\n', stderr: '' };
        if (args.includes('npm')) return { exitCode: 0, stdout: '10.9.0\n', stderr: '' };
        if (args.includes('curl')) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, status: 'ready' }), stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const sshTarget: ServerTarget = {
      id: 'ssh-prod-1',
      name: 'Authorized Linux Remote',
      platform: 'linux',
      connectionType: 'ssh',
      authorized: true,
      credentialRef: 'vault://ssh/godx-ops-key',
      host: '10.10.0.5',
      port: 22,
      sshUser: 'godx',
      allowedPaths: ['/opt/god-x'],
    };
    const sshCaps = await sshAdapter.detect(sshTarget);
    assert.equal(sshCaps.runtimeVersions.node, '22.14.0');
    assert.ok(capturedSshArgs.every((a) => a.includes('StrictHostKeyChecking=yes')));
    const sshHealth = await sshAdapter.healthCheck(sshTarget, 'god-x');
    assert.equal(sshHealth.healthy, true);

    // 3. Docker adapter (mocked executor) inspects version & container health without privileged flags
    const dockerAdapter = new DockerServerAdapter({
      executor: async (args) => {
        if (args[0] === 'version') return { exitCode: 0, stdout: '27.3.1\n', stderr: '' };
        if (args[0] === 'inspect' && args[2]?.includes('State.Running')) {
          return { exitCode: 0, stdout: 'true|healthy\n', stderr: '' };
        }
        if (args[0] === 'restart') return { exitCode: 0, stdout: 'godx-api\n', stderr: '' };
        return { exitCode: 0, stdout: 'god-x:0.1.0\n', stderr: '' };
      },
    });
    const dockerTarget: ServerTarget = {
      id: 'docker-1',
      name: 'GOD-X Container',
      platform: 'docker',
      connectionType: 'container',
      authorized: true,
      containerName: 'godx-api',
      allowedPaths: ['/app'],
    };
    const dockerCaps = await dockerAdapter.detect(dockerTarget);
    assert.equal(dockerCaps.dockerAvailable, true);
    const dockerHealth = await dockerAdapter.healthCheck(dockerTarget, 'god-x');
    assert.equal(dockerHealth.healthy, true);

    // SSH adapter rejects non-HTTP(S) or flag-injected healthUrl
    await assert.rejects(
      () => sshAdapter.healthCheck({ ...sshTarget, healthUrl: 'file:///etc/passwd' }, 'god-x'),
      /Invalid remote healthUrl/
    );
    await assert.rejects(
      () => sshAdapter.healthCheck({ ...sshTarget, healthUrl: '--output /tmp/pwn' }, 'god-x'),
      /Invalid remote healthUrl/
    );

    // 4. Future Kubernetes adapter honestly reports supported=false
    const k8sAdapter = new FutureCloudServerAdapter();
    const k8sCaps = await k8sAdapter.detect({
      id: 'k8s-future',
      name: 'Future Cluster',
      platform: 'kubernetes',
      connectionType: 'future-cloud',
      authorized: true,
      allowedPaths: ['/app'],
    });
    assert.equal(k8sCaps.supported, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Server Intelligence, Installer, and Repair HTTP routes enforce authentication and cross-tenant isolation', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-routes-sec-'));
  try {
    const registry = new ServerTargetRegistry({ projectRoot: workDir });
    registry.registerTarget({
      id: 'tenant-a-srv',
      name: 'Tenant A Server',
      platform: 'linux',
      connectionType: 'local',
      authorized: true,
      allowedPaths: [workDir],
      ownerUid: 'uid-alice',
    });

    const mockAuth: AuthMiddleware = async (req: AuthenticatedRequest, res, next) => {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }
      const token = authHeader.slice('Bearer '.length);
      req.authUser = { uid: token, email: `${token}@example.com`, emailVerified: true, isAdmin: false };
      next();
    };

    const installerEngine = new InstallerEngine(registry);
    const remediationExecutor = new RemediationExecutor(registry);
    const { serverIntelligenceRouter, repairRouter, automationRouter } =
      createServerIntelligenceRouters({
        requireVerifiedUser: mockAuth,
        targetRegistry: registry,
        remediationExecutor,
      });

    const app = express();
    app.use(express.json());
    app.use('/api/server-intelligence', serverIntelligenceRouter);
    app.use('/api/installer', createInstallerRouter({ requireVerifiedUser: mockAuth, engine: installerEngine }));
    app.use('/api/repair', repairRouter);
    app.use('/api/automation', automationRouter);

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Unauthenticated requests rejected with 401
      const unauthTargets = await fetch(`${baseUrl}/api/server-intelligence/targets`);
      assert.equal(unauthTargets.status, 401);

      const unauthDetect = await fetch(`${baseUrl}/api/installer/detect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'tenant-a-srv' }),
      });
      assert.equal(unauthDetect.status, 401);

      // 2. Tenant B cannot access Tenant A's target on status, installer, repair, or policies
      const bobStatus = await fetch(`${baseUrl}/api/server-intelligence/targets/tenant-a-srv/status`, {
        headers: { Authorization: 'Bearer uid-bob' },
      });
      assert.equal(bobStatus.status, 403);

      const bobDetect = await fetch(`${baseUrl}/api/installer/detect`, {
        method: 'POST',
        headers: { Authorization: 'Bearer uid-bob', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'tenant-a-srv' }),
      });
      assert.equal(bobDetect.status, 403);

      const bobDiag = await fetch(`${baseUrl}/api/repair/diagnose`, {
        method: 'POST',
        headers: { Authorization: 'Bearer uid-bob', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'tenant-a-srv', enableAiEnrichment: false }),
      });
      assert.equal(bobDiag.status, 403);

      const bobPolicy = await fetch(`${baseUrl}/api/automation/policies`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer uid-bob', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'tenant-a-srv', mode: 'diagnose-only' }),
      });
      assert.equal(bobPolicy.status, 403);

      // 3. Tenant A can access their own target cleanly
      const aliceDiag = await fetch(`${baseUrl}/api/repair/diagnose`, {
        method: 'POST',
        headers: { Authorization: 'Bearer uid-alice', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'tenant-a-srv', enableAiEnrichment: false }),
      });
      assert.equal(aliceDiag.status, 200);
      const aliceBody = (await aliceDiag.json()) as { plan?: { id: string } };
      assert.ok(aliceBody.plan?.id);

      // Tenant B cannot approve Tenant A's plan
      const bobApprove = await fetch(`${baseUrl}/api/repair/approve`, {
        method: 'POST',
        headers: { Authorization: 'Bearer uid-bob', 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: aliceBody.plan!.id }),
      });
      assert.equal(bobApprove.status, 403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
