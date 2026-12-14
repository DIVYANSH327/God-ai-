import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { resolveBindConfig, resolveDefaultArtexDir } from '../server/localRuntime';
import { isTcpPortOpen, type HealthProbePayload } from './runtimeState';

export interface CommandProbeResult {
  available: boolean;
  version?: string;
  command: string;
  resolvedPath?: string;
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

/**
 * Resolves tsx's direct ESM loader (`dist/loader.mjs`) so Node 20+ can run `server.ts`
 * in a single process via `node --import <fileUrl> server.ts` without spawning a nested
 * `tsx` CLI wrapper process or Windows named-pipe IPC server.
 */
export function resolveTsxLoaderPath(projectRoot: string): string | null {
  const loaderPath = path.join(projectRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs');
  return fs.existsSync(loaderPath) ? loaderPath : null;
}

export function resolveTsxLoaderUrl(projectRoot: string): string | null {
  const loaderPath = resolveTsxLoaderPath(projectRoot);
  return loaderPath ? pathToFileURL(loaderPath).href : null;
}

export interface NpmCommandSpec {
  command: string;
  args: string[];
  label: string;
  resolvedPath?: string;
}

export interface ResolveNpmOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  existsSync?: (targetPath: string) => boolean;
}

export interface ProbeNpmOptions extends ResolveNpmOptions {
  timeoutMs?: number;
  spawnSyncFn?: typeof spawnSync;
}

const SEMVER_LINE_PATTERN = /^v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/;

function getEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  key: string
): string | undefined {
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

function splitEnvPathEntries(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): string[] {
  const rawPath = getEnvCaseInsensitive(env, 'PATH') || '';
  const delimiter = platform === 'win32' ? ';' : ':';
  return rawPath
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"+|"+$/g, ''))
    .filter((entry) => entry.length > 0);
}

function isSafeJsScriptPath(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  return /\.(?:c|m)?js$/i.test(trimmed);
}

function resolveWindowsComSpec(
  env: NodeJS.ProcessEnv,
  existsSyncFn: (targetPath: string) => boolean
): string {
  const comSpec = getEnvCaseInsensitive(env, 'ComSpec')?.trim();
  if (comSpec && !/[\r\n\0]/.test(comSpec)) {
    return comSpec;
  }
  const systemRoot = getEnvCaseInsensitive(env, 'SystemRoot')?.trim();
  if (systemRoot) {
    const defaultCmd = path.win32.join(systemRoot, 'System32', 'cmd.exe');
    if (existsSyncFn(defaultCmd)) {
      return defaultCmd;
    }
  }
  return 'cmd.exe';
}

export function extractNpmVersionString(stdout: string, stderr: string): string | null {
  const stdoutLines = (stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of stdoutLines) {
    const match = line.match(SEMVER_LINE_PATTERN);
    if (match) return match[1];
  }
  if (stdoutLines.length > 0) {
    return stdoutLines[0];
  }

  const stderrLines = (stderr || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of stderrLines) {
    const match = line.match(SEMVER_LINE_PATTERN);
    if (match) return match[1];
  }
  return null;
}

/**
 * Resolves safe, ordered npm execution candidates without shell interpolation:
 * - On Windows: prefers direct `node.exe <npm-cli.js>` discovered from `npm_execpath`,
 *   PATH-ordered `npm.cmd` directories (`C:\Program Files\nodejs`, `%APPDATA%\npm`, etc.),
 *   and Node's bundled `npm-cli.js`, falling back to `ComSpec /d /c npm.cmd` (which avoids
 *   AutoRun scripts and Node 22 EINVAL on direct `.cmd` spawns).
 * - On Linux/macOS: preserves direct `npm` execution with `npm_execpath` fallback.
 */
export function resolveNpmCandidates(
  args: string[],
  options?: ResolveNpmOptions
): NpmCommandSpec[] {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const execPath = options?.execPath ?? process.execPath;
  const existsSyncFn = options?.existsSync ?? fs.existsSync;

  const candidates: NpmCommandSpec[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (spec: NpmCommandSpec) => {
    const key = `${spec.command}\0${spec.args.join('\0')}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    candidates.push(spec);
  };

  if (platform === 'win32') {
    const comSpec = resolveWindowsComSpec(env, existsSyncFn);

    // 1. Respect npm_execpath when invoked via npm/npx
    const npmExecPath = getEnvCaseInsensitive(env, 'npm_execpath')?.trim();
    if (npmExecPath && isSafeJsScriptPath(npmExecPath) && existsSyncFn(npmExecPath)) {
      pushUnique({
        command: execPath,
        args: [npmExecPath, ...args],
        label: 'npm_execpath',
        resolvedPath: npmExecPath,
      });
    }

    // 2. Scan Windows PATH entries in exact precedence order for npm.cmd
    let addedComSpecNpmCmd = false;
    for (const dir of splitEnvPathEntries(env, 'win32')) {
      const npmCmdPath = path.win32.join(dir, 'npm.cmd');
      if (!existsSyncFn(npmCmdPath)) {
        continue;
      }
      const siblingCliJs = path.win32.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (existsSyncFn(siblingCliJs)) {
        pushUnique({
          command: execPath,
          args: [siblingCliJs, ...args],
          label: 'npm-cli.js (from PATH npm.cmd)',
          resolvedPath: siblingCliJs,
        });
      } else if (!addedComSpecNpmCmd) {
        addedComSpecNpmCmd = true;
        pushUnique({
          command: comSpec,
          args: ['/d', '/c', 'npm.cmd', ...args],
          label: 'npm.cmd (via ComSpec)',
          resolvedPath: npmCmdPath,
        });
      }
    }

    // 3. Check npm-cli.js bundled alongside the running node.exe
    const nodeDir = path.win32.dirname(execPath);
    const bundledCliJs = path.win32.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSyncFn(bundledCliJs)) {
      pushUnique({
        command: execPath,
        args: [bundledCliJs, ...args],
        label: 'bundled npm-cli.js',
        resolvedPath: bundledCliJs,
      });
    }

    // 4. Safe ComSpec /d /c npm.cmd fallback for shims (Volta, fnm, Scoop, etc.)
    if (!addedComSpecNpmCmd) {
      pushUnique({
        command: comSpec,
        args: ['/d', '/c', 'npm.cmd', ...args],
        label: 'npm.cmd (ComSpec fallback)',
      });
    }

    return candidates;
  }

  // Linux / macOS: preserve native `npm` resolution first
  pushUnique({
    command: 'npm',
    args: [...args],
    label: 'npm',
  });

  const npmExecPath = getEnvCaseInsensitive(env, 'npm_execpath')?.trim();
  if (npmExecPath && isSafeJsScriptPath(npmExecPath) && existsSyncFn(npmExecPath)) {
    pushUnique({
      command: execPath,
      args: [npmExecPath, ...args],
      label: 'npm_execpath',
      resolvedPath: npmExecPath,
    });
  }

  return candidates;
}

export function buildNpmCommand(
  args: string[],
  platform: NodeJS.Platform = process.platform,
  options?: Omit<ResolveNpmOptions, 'platform'>
): { command: string; args: string[]; resolvedPath?: string } {
  const [primary] = resolveNpmCandidates(args, { ...options, platform });
  return {
    command: primary.command,
    args: primary.args,
    resolvedPath: primary.resolvedPath,
  };
}

export function probeCommandVersion(
  command: string,
  args: string[],
  cwd: string,
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; spawnSyncFn?: typeof spawnSync }
): CommandProbeResult {
  const runner = options?.spawnSyncFn ?? spawnSync;
  const res = runner(command, args, {
    cwd,
    env: options?.env ?? process.env,
    encoding: 'utf8',
    timeout: options?.timeoutMs ?? 12000,
    shell: false,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    return { available: false, command };
  }
  const stdout = typeof res.stdout === 'string' ? res.stdout : '';
  const stderr = typeof res.stderr === 'string' ? res.stderr : '';
  const combined = `${stdout} ${stderr}`.trim();
  const firstLine = combined.split(/\r?\n/)[0]?.trim() || '';
  return { available: true, version: firstLine, command };
}

export function probeNpmVersion(
  projectRoot: string,
  options?: ProbeNpmOptions
): CommandProbeResult {
  const runner = options?.spawnSyncFn ?? spawnSync;
  const env = options?.env ?? process.env;
  const timeoutMs = options?.timeoutMs ?? 12000;
  const candidates = resolveNpmCandidates(['--version'], {
    platform: options?.platform,
    env,
    execPath: options?.execPath,
    existsSync: options?.existsSync,
  });

  for (const candidate of candidates) {
    const res = runner(candidate.command, candidate.args, {
      cwd: projectRoot,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      windowsHide: true,
    });
    if (res.error || res.status !== 0) {
      continue;
    }
    const stdout = typeof res.stdout === 'string' ? res.stdout : '';
    const stderr = typeof res.stderr === 'string' ? res.stderr : '';
    const version = extractNpmVersionString(stdout, stderr);
    if (version) {
      return {
        available: true,
        version,
        command: 'npm',
        resolvedPath: candidate.resolvedPath,
      };
    }
  }

  return { available: false, command: 'npm' };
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
  tsxLoaderUrl: string | null;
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
  const tsxLoaderUrl = resolveTsxLoaderUrl(projectRoot);
  if (!tsxCliPath && !tsxLoaderUrl && !missing.includes('tsx')) {
    missing.push('tsx');
  }

  return {
    ok: missing.length === 0,
    missing,
    tsxCliPath,
    tsxLoaderUrl,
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
  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split('.')[0] || '0', 10);
  const isPrereleaseNode = /-(?:alpha|beta|nightly|rc|pre)/i.test(nodeVersion);
  if (nodeMajor < 20) {
    checks.push({
      name: 'Node.js Runtime',
      status: 'fail',
      detail: `v${nodeVersion} is below Node.js 20`,
      remediation: 'Install Node.js 22 LTS from https://nodejs.org/',
    });
  } else if (isPrereleaseNode) {
    checks.push({
      name: 'Node.js Runtime',
      status: 'warn',
      detail: `v${nodeVersion} (prerelease build detected; Node.js 22 LTS recommended for Windows stability)`,
      remediation: 'If native modules or loaders behave unpredictably, switch to Node.js 22 LTS.',
    });
  } else {
    checks.push({
      name: 'Node.js Runtime',
      status: 'pass',
      detail: `v${nodeVersion} (meets >= 20 requirement)`,
    });
  }

  // 3. npm
  const npmProbe = probeNpmVersion(projectRoot, { env });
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
