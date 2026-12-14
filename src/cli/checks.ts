import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveBindConfig, resolveDefaultArtexDir } from '../server/localRuntime';
import { isTcpPortOpen, type HealthProbePayload } from './runtimeState';

export interface CommandProbeResult {
  available: boolean;
  version?: string;
  command: string;
}

export interface ModuleStatusEntry {
  id: string;
  name: string;
  category: 'core' | 'ai' | 'security' | 'benchmark' | 'research';
  implemented: boolean;
  runtimeMode: 'active' | 'export-only' | 'missing';
  verifiedFiles: string[];
  missingFiles: string[];
  liveHealthy?: boolean;
  summary: string;
}

export interface DoctorCheckItem {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
  remediation?: string;
}

export function resolveTsxCliPath(projectRoot: string): string | null {
  const pkgPath = path.join(projectRoot, 'node_modules', 'tsx', 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      bin?: string | Record<string, string>;
    };
    const rel =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : pkg.bin && typeof pkg.bin.tsx === 'string'
          ? pkg.bin.tsx
          : null;
    if (!rel) return null;
    const resolved = path.resolve(path.dirname(pkgPath), rel);
    return fs.existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

export function buildNpmCommand(
  args: string[],
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[] } {
  if (platform === 'win32') {
    return { command: 'cmd.exe', args: ['/c', 'npm', ...args] };
  }
  return { command: 'npm', args };
}

export function probeCommandVersion(
  command: string,
  args: string[],
  cwd: string
): CommandProbeResult {
  const res = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 4000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    return { available: false, command };
  }
  const combined = `${res.stdout || ''} ${res.stderr || ''}`.trim();
  const firstLine = combined.split(/\r?\n/)[0]?.trim() || '';
  return { available: true, version: firstLine, command };
}

export function probeNpmVersion(projectRoot: string): CommandProbeResult {
  const spec = buildNpmCommand(['--version']);
  const result = probeCommandVersion(spec.command, spec.args, projectRoot);
  return { ...result, command: 'npm' };
}

export function probePython3Version(projectRoot: string): CommandProbeResult {
  const candidates =
    process.platform === 'win32'
      ? [
          { command: 'py', args: ['-3', '--version'] },
          { command: 'python', args: ['--version'] },
          { command: 'python3', args: ['--version'] },
        ]
      : [
          { command: 'python3', args: ['--version'] },
          { command: 'python', args: ['--version'] },
        ];

  for (const candidate of candidates) {
    const res = probeCommandVersion(candidate.command, candidate.args, projectRoot);
    if (res.available && res.version && /Python\s+3\./i.test(res.version)) {
      return res;
    }
  }
  return { available: false, command: 'python3' };
}

export function readPackageMeta(projectRoot: string): { name: string; version: string } {
  const pkgPath = path.join(projectRoot, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      name?: string;
      version?: string;
    };
    return {
      name: pkg.name || 'god-x',
      version: pkg.version || '0.1.0',
    };
  } catch {
    return { name: 'god-x', version: 'unknown' };
  }
}

/**
 * Parses .env key names ONLY (never returns values) to check whether optional/required
 * configuration variables are declared without exposing secrets.
 */
export function inspectEnvConfiguration(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env
): {
  envFileExists: boolean;
  envExampleExists: boolean;
  geminiConfigured: boolean;
  postgresConfigured: boolean;
  bindHost: string;
  bindPort: number;
  artexDir: string;
  artexDirExists: boolean;
} {
  const envPath = path.join(projectRoot, '.env');
  const envExamplePath = path.join(projectRoot, '.env.example');
  const envFileExists = fs.existsSync(envPath);
  const envExampleExists = fs.existsSync(envExamplePath);

  const fileValues = new Map<string, string>();
  if (envFileExists) {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIndex = line.indexOf('=');
      if (eqIndex <= 0) continue;
      const key = line.slice(0, eqIndex).trim();
      const val = line
        .slice(eqIndex + 1)
        .trim()
        .replace(/^['"]|['"]$/g, '');
      if (val) fileValues.set(key, val);
    }
  }

  const hasNonEmpty = (key: string) =>
    Boolean((env[key] && env[key]!.trim().length > 0) || fileValues.has(key));

  const mergedHostPortEnv: NodeJS.ProcessEnv = {
    ...env,
    HOST: env.HOST ?? fileValues.get('HOST'),
    PORT: env.PORT ?? fileValues.get('PORT'),
  };
  // Local CLI bind check treats local execution as loopback-first unless HOST is explicitly set
  delete mergedHostPortEnv.K_SERVICE;
  delete mergedHostPortEnv.K_REVISION;
  delete mergedHostPortEnv.CLOUD_RUN_JOB;
  delete mergedHostPortEnv.GOOGLE_CLOUD_WORKSTATIONS;

  const bind = resolveBindConfig(mergedHostPortEnv);
  const artexDir = resolveDefaultArtexDir({ env });

  return {
    envFileExists,
    envExampleExists,
    geminiConfigured: hasNonEmpty('GEMINI_API_KEY'),
    postgresConfigured: hasNonEmpty('SQL_HOST') && hasNonEmpty('SQL_DB_NAME'),
    bindHost: bind.host,
    bindPort: bind.port,
    artexDir,
    artexDirExists: fs.existsSync(artexDir),
  };
}

export function checkRequiredDependencies(projectRoot: string): {
  ok: boolean;
  missing: string[];
  tsxCliPath: string | null;
} {
  const requiredPackages = ['express', 'vite', 'react', 'tsx', '@google/genai', 'dotenv'];
  const missing: string[] = [];

  for (const pkg of requiredPackages) {
    const pkgDir = path.join(projectRoot, 'node_modules', ...pkg.split('/'));
    if (!fs.existsSync(pkgDir)) {
      missing.push(pkg);
    }
  }

  const tsxCliPath = resolveTsxCliPath(projectRoot);
  if (!tsxCliPath && !missing.includes('tsx')) {
    missing.push('tsx');
  }

  return {
    ok: missing.length === 0,
    missing,
    tsxCliPath,
  };
}

const MODULE_DEFINITIONS: Array<{
  id: string;
  name: string;
  category: ModuleStatusEntry['category'];
  runtimeMode: 'active' | 'export-only';
  files: string[];
  healthKey: string;
  summary: string;
}> = [
  {
    id: 'god-core',
    name: 'GOD-X Core',
    category: 'core',
    runtimeMode: 'active',
    files: ['server.ts', 'src/server/providers.ts', 'src/server/chatRoutes.ts'],
    healthKey: 'godCore',
    summary: 'Express API core, streaming chat, voice, and server-side Gemini proxy',
  },
  {
    id: 'godx-llm',
    name: 'GOD-X LLM',
    category: 'ai',
    runtimeMode: 'active',
    files: ['src/godx-llm/modelCatalogue.ts', 'src/server/godxLlmRoutes.ts'],
    healthKey: 'godxLlm',
    summary: 'Model catalogue, dataset factory, and protected LLM API routes',
  },
  {
    id: 'knowledge-retrieval',
    name: 'Knowledge Retrieval Bridge',
    category: 'ai',
    runtimeMode: 'active',
    files: ['src/godx-llm/knowledgeRetrieval.ts'],
    healthKey: 'knowledgeRetrieval',
    summary: 'Verified TF-IDF & hybrid knowledge indexing and retrieval bridge',
  },
  {
    id: 'training-lab',
    name: 'Training Lab',
    category: 'ai',
    runtimeMode: 'export-only',
    files: ['src/godx-llm/trainingLab.ts'],
    healthKey: 'trainingLab',
    summary: 'Dataset packaging, QLoRA script & notebook export (external GPU training)',
  },
  {
    id: 'evaluation-lab',
    name: 'Evaluation Lab',
    category: 'ai',
    runtimeMode: 'active',
    files: ['src/godx-llm/evaluationEngine.ts'],
    healthKey: 'evaluationLab',
    summary: 'Deterministic model & safety benchmark evaluation engine',
  },
  {
    id: 'cyber-agent',
    name: 'Cyber Agent',
    category: 'security',
    runtimeMode: 'active',
    files: ['src/godx-llm/cyberAgentPolicy.ts'],
    healthKey: 'cyberAgent',
    summary: 'Defensive cybersecurity policy guard and authorization enforcement',
  },
  {
    id: 'sentinel',
    name: 'Sentinel',
    category: 'security',
    runtimeMode: 'active',
    files: ['src/server/sentinelRoutes.ts', 'sentinel-agent/god_sentinel_agent.py'],
    healthKey: 'sentinel',
    summary: 'Endpoint telemetry monitoring, atomic enrollment, and Python agent',
  },
  {
    id: 'quantum-shield',
    name: 'Quantum Shield',
    category: 'security',
    runtimeMode: 'active',
    files: ['src/server/quantumShieldRoutes.ts', 'src/server/quantumShieldCrypto.ts'],
    healthKey: 'quantumShield',
    summary: 'Post-quantum cryptography, Cloud KMS envelope hooks, and RBAC health',
  },
  {
    id: 'visionbench',
    name: 'VisionBench',
    category: 'benchmark',
    runtimeMode: 'active',
    files: [
      'src/visionbench/sceneGenerator.ts',
      'src/visionbench/questionOracle.ts',
      'src/visionbench/evaluator.ts',
      'src/server/visionBenchRoutes.ts',
    ],
    healthKey: 'visionBench',
    summary: 'Warehouse robotics synthetic benchmark factory & geometric oracle',
  },
  {
    id: 'digital-core',
    name: 'Secure Digital Core',
    category: 'security',
    runtimeMode: 'active',
    files: ['src/server/digitalCore/digitalCoreRoutes.ts', 'src/server/digitalCore/auditLedger.ts'],
    healthKey: 'digitalCore',
    summary: 'Least-privilege identity registry, tool gateway, audit ledger, and E-Stop',
  },
];

/**
 * Inspects real on-disk implementation files and optional live server health data
 * for every preserved GOD-X module. Never fabricates module availability.
 */
export function inspectImplementedModules(
  projectRoot: string,
  liveHealth?: HealthProbePayload
): ModuleStatusEntry[] {
  return MODULE_DEFINITIONS.map((def) => {
    const verifiedFiles: string[] = [];
    const missingFiles: string[] = [];

    for (const rel of def.files) {
      const full = path.join(projectRoot, rel);
      if (fs.existsSync(full)) {
        verifiedFiles.push(rel);
      } else {
        missingFiles.push(rel);
      }
    }

    const implemented = missingFiles.length === 0;
    const liveVal = liveHealth?.modules?.[def.healthKey];
    const liveHealthy = liveVal !== undefined ? Boolean(liveVal) : undefined;

    return {
      id: def.id,
      name: def.name,
      category: def.category,
      implemented,
      runtimeMode: implemented ? def.runtimeMode : 'missing',
      verifiedFiles,
      missingFiles,
      liveHealthy,
      summary: def.summary,
    };
  });
}

export async function runDoctorDiagnostics(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<DoctorCheckItem[]> {
  const checks: DoctorCheckItem[] = [];

  // 1. OS & Runtime
  checks.push({
    name: 'Operating System',
    status: 'pass',
    detail: `${os.platform()} (${os.arch()}) — ${os.release()}`,
  });

  // 2. Node.js version
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] || '0', 10);
  if (nodeMajor >= 20) {
    checks.push({
      name: 'Node.js Runtime',
      status: 'pass',
      detail: `v${process.versions.node} (meets >= 20 requirement)`,
    });
  } else {
    checks.push({
      name: 'Node.js Runtime',
      status: 'fail',
      detail: `v${process.versions.node} is below Node.js 20`,
      remediation: 'Install Node.js 22 LTS from https://nodejs.org/',
    });
  }

  // 3. npm
  const npmProbe = probeNpmVersion(projectRoot);
  checks.push(
    npmProbe.available
      ? { name: 'npm CLI', status: 'pass', detail: `v${npmProbe.version}` }
      : {
          name: 'npm CLI',
          status: 'fail',
          detail: 'npm was not found on PATH',
          remediation: 'Ensure Node.js/npm is installed and on your system PATH.',
        }
  );

  // 4. Dependencies
  const deps = checkRequiredDependencies(projectRoot);
  checks.push(
    deps.ok
      ? { name: 'Project Dependencies', status: 'pass', detail: 'All core packages installed in node_modules' }
      : {
          name: 'Project Dependencies',
          status: 'fail',
          detail: `Missing packages: ${deps.missing.join(', ')}`,
          remediation: 'Run `godx install` or `npm install`.',
        }
  );

  // 5. Configuration & Bind Security
  const cfg = inspectEnvConfiguration(projectRoot, env);
  checks.push(
    cfg.envFileExists
      ? {
          name: 'Environment File (.env)',
          status: 'pass',
          detail: `Present — bind ${cfg.bindHost}:${cfg.bindPort}, Gemini ${cfg.geminiConfigured ? 'configured' : 'not set'}`,
        }
      : {
          name: 'Environment File (.env)',
          status: 'warn',
          detail: `No .env file found (using defaults: ${cfg.bindHost}:${cfg.bindPort})`,
          remediation: 'Copy .env.example to .env and configure GEMINI_API_KEY if using live AI endpoints.',
        }
  );

  // 6. Local GOD-X Port availability
  const godxPortOpen = await isTcpPortOpen(cfg.bindHost, cfg.bindPort);
  checks.push({
    name: `Local Port ${cfg.bindPort}`,
    status: 'pass',
    detail: godxPortOpen
      ? `Port ${cfg.bindPort} is currently active on ${cfg.bindHost}`
      : `Port ${cfg.bindPort} is free on ${cfg.bindHost}`,
  });

  // 7. Python 3 (Sentinel Agent tests)
  const pyProbe = probePython3Version(projectRoot);
  checks.push(
    pyProbe.available
      ? { name: 'Python 3 (Sentinel)', status: 'pass', detail: `${pyProbe.version} (${pyProbe.command})` }
      : {
          name: 'Python 3 (Sentinel)',
          status: 'warn',
          detail: 'Python 3 not found on PATH (only required for Sentinel Python agent/tests)',
          remediation: 'Install Python 3.11+ if running Sentinel endpoint agent tests.',
        }
  );

  // 8. Java JRE (Firestore Rules Emulator)
  const javaProbe = probeCommandVersion('java', ['-version'], projectRoot);
  checks.push(
    javaProbe.available
      ? { name: 'Java JRE (Firestore Rules Tests)', status: 'pass', detail: javaProbe.version || 'Available' }
      : {
          name: 'Java JRE (Firestore Rules Tests)',
          status: 'warn',
          detail: 'Java not found on PATH — `npm run test:rules` requires Java JRE for Firebase Emulator',
          remediation: 'Install OpenJDK 17+ to run local Firebase Firestore Rules Emulator tests.',
        }
  );

  // 9. Future Phase 3 Readiness — Docker Desktop & ARTEX Path (Strictly Read-Only!)
  const dockerProbe = probeCommandVersion('docker', ['--version'], projectRoot);
  checks.push(
    dockerProbe.available
      ? {
          name: 'Docker Engine (Future Phase 3 ARTEX)',
          status: 'pass',
          detail: dockerProbe.version || 'Docker available',
        }
      : {
          name: 'Docker Engine (Future Phase 3 ARTEX)',
          status: 'warn',
          detail: 'Docker not detected (not required for Phase 2; required for Phase 3 ARTEX isolation)',
        }
  );

  checks.push({
    name: 'ARTEX External Path (Unmanaged in Phase 2)',
    status: 'pass',
    detail: `${cfg.artexDir} (${cfg.artexDirExists ? 'directory exists' : 'not installed yet — Phase 3'})`,
  });

  return checks;
}
