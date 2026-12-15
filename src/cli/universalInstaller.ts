import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LOCAL_BIND_HOST,
  DEFAULT_LISTEN_PORT,
} from '../server/localRuntime.ts';
import { InstallerEngine } from '../server/installer/InstallerEngine.ts';
import { computeFileSha256 } from '../server/installer/DependencyResolver.ts';
import { RemediationExecutor } from '../server/repair/RemediationExecutor.ts';
import { ServerTargetRegistry } from '../server/serverAdapters/targetRegistry.ts';
import {
  checkRequiredDependencies,
  evaluateRuntimeCompatibility,
  inspectEnvConfiguration,
  probeCommandVersion,
  probeNpmVersion,
  probePython3Version,
  readPackageMeta,
  verifyHealthRouteDefined,
  type RuntimeCompatibilityReport,
} from './checks.ts';
import { redactSecrets } from './redact.ts';
import {
  clearServerState,
  getLogFilePath,
  isProcessAlive,
  isTcpPortOpen,
  probeGodxHealth,
  readServerState,
  resolveRuntimeDir,
} from './runtimeState.ts';
import {
  appendRuntimeLog,
  runNpmLifecycleTask,
  startGodxServer,
  stopGodxServer,
} from './serverControl.ts';
import {
  createStyler,
  detectTerminalCapabilities,
  type OutputWriter,
} from './ui.ts';

export type InstallMode = 'laptop' | 'server' | 'development';

export type DetectedPlatformFamily = 'windows' | 'linux' | 'macos' | 'unsupported';

export interface SystemProfile {
  platformFamily: DetectedPlatformFamily;
  rawPlatform: string;
  osName: string;
  osVersion: string;
  distroId?: string;
  distroName?: string;
  arch: string;
  archLabel: string;
  supported: boolean;
  unsupportedReason?: string;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  availableDiskBytes: number | null;
  writePermissionOk: boolean;
  isPrivileged: boolean;
  networkReachable: boolean | null;
  packageManagers: string[];
  lockfileStrategy: 'bun.lock+npm' | 'package-lock.json' | 'none';
  runtimeCompatibility: RuntimeCompatibilityReport;
  npmVersion: string | null;
  bunVersion: string | null;
}

export interface DetectSystemOptions {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  platformOverride?: NodeJS.Platform | string;
  archOverride?: string;
  osReleaseContent?: string;
  osReleaseVersion?: string;
  totalMemoryBytes?: number;
  freeMemoryBytes?: number;
  availableDiskBytes?: number | null;
  nodeVersionOverride?: string;
  pythonVersionOverride?: string | null;
  npmVersionOverride?: string | null;
  bunVersionOverride?: string | null;
  isPrivilegedOverride?: boolean;
  checkNetwork?: boolean;
  networkProbeFn?: () => Promise<boolean>;
}

const SUPPORTED_ARCHS = new Set(['x64', 'arm64']);
const MIN_INSTALL_DISK_BYTES = 250 * 1024 * 1024; // 250 MB
const MIN_INSTALL_RAM_BYTES = 512 * 1024 * 1024; // 512 MB total RAM

export function parseLinuxOsRelease(content: string): { id: string; name: string; version: string } {
  const map: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    map[key] = val;
  }
  return {
    id: (map.ID || 'linux').toLowerCase(),
    name: map.PRETTY_NAME || map.NAME || 'Linux',
    version: map.VERSION_ID || '',
  };
}

export function detectLocalDiskBytes(targetPath: string): number | null {
  try {
    const probe = fs.existsSync(targetPath) ? targetPath : path.dirname(targetPath);
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(probe);
      return Number(stat.bavail) * Number(stat.bsize);
    }
  } catch {
    // Fallback when statfsSync is unsupported
  }
  return null;
}

export async function detectSystemProfile(options: DetectSystemOptions): Promise<SystemProfile> {
  const env = options.env ?? process.env;
  const rawPlatform = options.platformOverride ?? process.platform;
  const arch = options.archOverride ?? process.arch;
  const release = options.osReleaseVersion ?? os.release();

  let platformFamily: DetectedPlatformFamily = 'unsupported';
  let osName = rawPlatform;
  let osVersion = release;
  let distroId: string | undefined;
  let distroName: string | undefined;

  if (rawPlatform === 'win32') {
    platformFamily = 'windows';
    const buildParts = release.split('.');
    const major = Number.parseInt(buildParts[0] || '0', 10);
    const build = Number.parseInt(buildParts[2] || '0', 10);
    if (major >= 10 && build >= 22000) {
      osName = 'Windows 11';
    } else if (major >= 10) {
      osName = 'Windows 10';
    } else {
      osName = `Windows (${release})`;
    }
  } else if (rawPlatform === 'darwin') {
    platformFamily = 'macos';
    osName = arch === 'arm64' ? 'macOS (Apple Silicon)' : 'macOS (Intel)';
  } else if (rawPlatform === 'linux') {
    platformFamily = 'linux';
    let osRelText = options.osReleaseContent;
    if (osRelText === undefined && fs.existsSync('/etc/os-release')) {
      try {
        osRelText = fs.readFileSync('/etc/os-release', 'utf8');
      } catch {
        osRelText = '';
      }
    }
    if (osRelText) {
      const parsed = parseLinuxOsRelease(osRelText);
      distroId = parsed.id;
      distroName = parsed.name;
      osName = parsed.name;
      osVersion = parsed.version || release;
    } else {
      osName = 'Linux';
    }
  }

  const archLabel =
    arch === 'arm64'
      ? platformFamily === 'macos'
        ? 'arm64 (Apple Silicon)'
        : 'arm64 (ARM 64-bit)'
      : arch === 'x64'
        ? 'x64 (64-bit)'
        : `${arch} (unsupported)`;

  let supported = true;
  let unsupportedReason: string | undefined;
  if (platformFamily === 'unsupported') {
    supported = false;
    unsupportedReason = `Operating system "${rawPlatform}" is not supported. Supported platforms: Windows 10/11, Ubuntu/Debian & major Linux distros, and macOS (Intel/Apple Silicon).`;
  } else if (!SUPPORTED_ARCHS.has(arch)) {
    supported = false;
    unsupportedReason = `CPU architecture "${arch}" is not supported. GOD-X requires a 64-bit x64 or arm64 architecture.`;
  } else if (platformFamily === 'windows') {
    const winMajor = Number.parseInt(release.split('.')[0] || '10', 10);
    if (winMajor > 0 && winMajor < 10) {
      supported = false;
      unsupportedReason = `Windows version ${release} is unsupported. GOD-X requires Windows 10 or Windows 11.`;
    }
  }

  const totalMemoryBytes = options.totalMemoryBytes ?? os.totalmem();
  const freeMemoryBytes = options.freeMemoryBytes ?? os.freemem();
  const availableDiskBytes =
    options.availableDiskBytes !== undefined
      ? options.availableDiskBytes
      : detectLocalDiskBytes(options.projectRoot);

  let writePermissionOk = true;
  try {
    const probeDir = fs.existsSync(options.projectRoot)
      ? options.projectRoot
      : path.dirname(options.projectRoot);
    fs.accessSync(probeDir, fs.constants.W_OK);
  } catch {
    writePermissionOk = false;
  }

  const isPrivileged =
    options.isPrivilegedOverride ??
    (rawPlatform === 'win32'
      ? false
      : typeof process.getuid === 'function'
        ? process.getuid() === 0
        : false);

  const npmVersion =
    options.npmVersionOverride !== undefined
      ? options.npmVersionOverride
      : (() => {
          const probe = probeNpmVersion(options.projectRoot, { env });
          return probe.available ? probe.version || 'detected' : null;
        })();

  const bunVersion =
    options.bunVersionOverride !== undefined
      ? options.bunVersionOverride
      : (() => {
          const probe = probeCommandVersion('bun', ['--version'], options.projectRoot);
          return probe.available ? probe.version || 'detected' : null;
        })();

  const packageManagers: string[] = [];
  if (npmVersion) packageManagers.push('npm');
  if (bunVersion) packageManagers.push('bun');

  const hasBunLock = fs.existsSync(path.join(options.projectRoot, 'bun.lock'));
  const hasNpmLock = fs.existsSync(path.join(options.projectRoot, 'package-lock.json'));
  const lockfileStrategy: SystemProfile['lockfileStrategy'] = hasBunLock
    ? 'bun.lock+npm'
    : hasNpmLock
      ? 'package-lock.json'
      : 'none';

  const pythonVersion =
    options.pythonVersionOverride !== undefined
      ? options.pythonVersionOverride
      : (() => {
          const py = probePython3Version(options.projectRoot);
          return py.available ? py.version || null : null;
        })();

  const runtimeCompatibility = evaluateRuntimeCompatibility(options.projectRoot, {
    nodeVersion: options.nodeVersionOverride,
    pythonVersion,
  });

  let networkReachable: boolean | null = null;
  if (options.checkNetwork) {
    if (options.networkProbeFn) {
      networkReachable = await options.networkProbeFn();
    } else {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        const res = await fetch('https://registry.npmjs.org/-/ping', {
          method: 'GET',
          signal: controller.signal,
        });
        clearTimeout(timer);
        networkReachable = res.ok;
      } catch {
        networkReachable = false;
      }
    }
  }

  return {
    platformFamily,
    rawPlatform,
    osName,
    osVersion,
    distroId,
    distroName,
    arch,
    archLabel,
    supported,
    unsupportedReason,
    totalMemoryBytes,
    freeMemoryBytes,
    availableDiskBytes,
    writePermissionOk,
    isPrivileged,
    networkReachable,
    packageManagers,
    lockfileStrategy,
    runtimeCompatibility,
    npmVersion,
    bunVersion,
  };
}

export interface ManifestChecksumVerificationResult {
  ok: boolean;
  expectedSha256?: string;
  actualSha256?: string;
  artifactName: string;
  error?: string;
}

/**
 * Parses either a JSON manifest (`{ files: [{ path, sha256 }] }` or `{ artifacts: ... }`)
 * or a standard SHA256SUMS text file (`<64-hex>  <filename>`).
 */
export function parseChecksumManifest(rawText: string): Record<string, string> {
  const trimmed = rawText.trim();
  const map: Record<string, string> = {};
  if (!trimmed) return map;

  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as {
      archiveSha256?: string;
      archiveName?: string;
      files?: Array<{ path?: string; sha256?: string }>;
      artifacts?: Array<{ path?: string; name?: string; sha256?: string }>;
      checksums?: Record<string, string>;
    };
    if (parsed.archiveName && parsed.archiveSha256) {
      map[parsed.archiveName] = parsed.archiveSha256.toLowerCase();
    }
    if (parsed.checksums && typeof parsed.checksums === 'object') {
      for (const [k, v] of Object.entries(parsed.checksums)) {
        if (typeof v === 'string' && /^[a-f0-9]{64}$/i.test(v.trim())) {
          map[k] = v.trim().toLowerCase();
        }
      }
    }
    for (const item of [...(parsed.files || []), ...(parsed.artifacts || [])]) {
      const key =
        typeof item.path === 'string'
          ? item.path
          : 'name' in item && typeof item.name === 'string'
            ? item.name
            : undefined;
      if (key && item.sha256 && /^[a-f0-9]{64}$/i.test(item.sha256.trim())) {
        map[key] = item.sha256.trim().toLowerCase();
      }
    }
    return map;
  }

  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) continue;
    const match = clean.match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (match) {
      map[match[2].trim()] = match[1].toLowerCase();
    }
  }
  return map;
}

/**
 * Verifies a downloaded file's SHA-256 checksum against a real manifest file.
 * Fails closed on missing file, missing manifest entry, path traversal, or hash mismatch.
 */
export function verifyArtifactAgainstManifest(
  artifactPath: string,
  manifestPath: string,
  manifestKey?: string
): ManifestChecksumVerificationResult {
  const artifactName = manifestKey || path.basename(artifactPath);
  if (artifactName.includes('..') || path.isAbsolute(artifactName)) {
    return {
      ok: false,
      artifactName,
      error: `Unsafe artifact manifest key "${artifactName}" rejected.`,
    };
  }
  if (!fs.existsSync(artifactPath)) {
    return { ok: false, artifactName, error: `Artifact file not found: ${artifactPath}` };
  }
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, artifactName, error: `Checksum manifest not found: ${manifestPath}` };
  }

  let checksums: Record<string, string>;
  try {
    checksums = parseChecksumManifest(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      artifactName,
      error: `Failed to parse checksum manifest: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const expectedSha256 = manifestKey
    ? checksums[manifestKey]
    : checksums[path.basename(artifactPath)];
  if (!expectedSha256 || !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
    return {
      ok: false,
      artifactName,
      error: `No valid SHA-256 checksum found in manifest for "${artifactName}". Refusing unverified installation.`,
    };
  }

  const actualSha256 = computeFileSha256(artifactPath);
  if (actualSha256 !== expectedSha256.toLowerCase()) {
    return {
      ok: false,
      artifactName,
      expectedSha256: expectedSha256.toLowerCase(),
      actualSha256,
      error: `SHA-256 verification FAILED for "${artifactName}" (expected ${expectedSha256.slice(0, 12)}..., got ${actualSha256.slice(0, 12)}...).`,
    };
  }

  return {
    ok: true,
    artifactName,
    expectedSha256: expectedSha256.toLowerCase(),
    actualSha256,
  };
}

export interface SecureEnvGenerationResult {
  ok: boolean;
  envPath: string;
  created: boolean;
  preservedExisting: boolean;
  permissionsRestricted: boolean;
  issues: string[];
  bindHost: string;
  bindPort: number;
}

export function ensureSecureLocalEnv(options: {
  projectRoot: string;
  mode: InstallMode;
  host?: string;
  port?: number;
  platform?: NodeJS.Platform;
}): SecureEnvGenerationResult {
  const envPath = path.join(options.projectRoot, '.env');
  const plat = options.platform ?? process.platform;
  const host = options.host || DEFAULT_LOCAL_BIND_HOST;
  const port = options.port ?? DEFAULT_LISTEN_PORT;
  const issues: string[] = [];

  if (host === '0.0.0.0' || host === '::') {
    issues.push(
      `Insecure default public binding "${host}" blocked. Keep HOST=127.0.0.1 until authenticated proxy/TLS access is explicitly configured.`
    );
    return {
      ok: false,
      envPath,
      created: false,
      preservedExisting: fs.existsSync(envPath),
      permissionsRestricted: false,
      issues,
      bindHost: host,
      bindPort: port,
    };
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    issues.push(`Invalid PORT "${port}". Must be an integer between 1 and 65535.`);
    return {
      ok: false,
      envPath,
      created: false,
      preservedExisting: fs.existsSync(envPath),
      permissionsRestricted: false,
      issues,
      bindHost: host,
      bindPort: port,
    };
  }

  const existed = fs.existsSync(envPath);
  const existingLines = existed ? fs.readFileSync(envPath, 'utf8').split(/\r?\n/) : [];
  const existingKeys = new Set<string>();
  for (const rawLine of existingLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      existingKeys.add(trimmed.slice(0, eq).trim());
    }
  }

  const requiredDefaults: Array<[string, string]> = [
    ['NODE_ENV', options.mode === 'development' ? 'development' : 'development'],
    ['HOST', host],
    ['PORT', String(port)],
    ['APP_URL', `http://${host}:${port}`],
    ['GOD_SECURITY_STATE_BACKEND', 'auto'],
    ['GOD_ARTEX_ENABLED', 'false'],
  ];

  if (!existed) {
    const lines = [
      '# GOD-X Local Environment Configuration (generated by GOD-X Universal Installer)',
      '# Keep this file private (0600 permissions on Linux/macOS; user-only ACL on Windows).',
      '# Never commit .env or API keys to Git.',
      '',
      ...requiredDefaults.map(([k, v]) => `${k}="${v}"`),
      '',
      '# Optional: add your Gemini API key to enable live AI responses',
      'GEMINI_API_KEY=""',
      '',
    ];
    fs.writeFileSync(envPath, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  } else {
    const missingEntries = requiredDefaults.filter(([k]) => !existingKeys.has(k));
    if (missingEntries.length > 0) {
      const additions = [
        '',
        '# Added safe defaults by GOD-X Universal Installer (existing keys preserved)',
        ...missingEntries.map(([k, v]) => `${k}="${v}"`),
        '',
      ];
      fs.appendFileSync(envPath, additions.join('\n'), 'utf8');
    }
  }

  let permissionsRestricted = false;
  if (plat !== 'win32') {
    try {
      fs.chmodSync(envPath, 0o600);
      const modeBits = fs.statSync(envPath).mode & 0o777;
      permissionsRestricted = modeBits === 0o600;
    } catch {
      issues.push(`Unable to enforce chmod 600 on ${envPath}.`);
    }
  } else {
    // On Windows, NTFS ACLs are enforced via icacls in install.ps1
    permissionsRestricted = true;
  }

  let bindHost = host;
  let bindPort = port;
  try {
    const cfgCheck = inspectEnvConfiguration(options.projectRoot, {
      HOST: host,
      PORT: String(port),
    });
    bindHost = cfgCheck.bindHost;
    bindPort = cfgCheck.bindPort;
  } catch (err) {
    issues.push(err instanceof Error ? err.message : String(err));
  }

  return {
    ok: issues.length === 0,
    envPath,
    created: !existed,
    preservedExisting: existed,
    permissionsRestricted,
    issues,
    bindHost,
    bindPort,
  };
}

export function generateSystemdServiceUnit(options: {
  projectRoot: string;
  user: string;
  nodeExecPath?: string;
  port?: number;
}): string {
  const safeUser = /^[a-z_][a-z0-9._-]{0,63}$/i.test(options.user) ? options.user : 'godx';
  const nodeBin = options.nodeExecPath || '/usr/bin/node';
  const port = options.port ?? DEFAULT_LISTEN_PORT;
  return [
    '[Unit]',
    'Description=GOD-X Local Intelligence Platform (Loopback-First)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `User=${safeUser}`,
    `WorkingDirectory=${options.projectRoot}`,
    `EnvironmentFile=-${path.join(options.projectRoot, '.env')}`,
    'Environment=HOST=127.0.0.1',
    `Environment=PORT=${port}`,
    'Environment=DISABLE_HMR=true',
    `ExecStart=${nodeBin} ${path.join(options.projectRoot, 'server.ts')}`,
    'Restart=on-failure',
    'RestartSec=5',
    'NoNewPrivileges=true',
    'PrivateTmp=true',
    'ProtectSystem=strict',
    `ReadWritePaths=${options.projectRoot}`,
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

export function generateLaunchdPlist(options: {
  projectRoot: string;
  nodeExecPath?: string;
  logFile: string;
}): string {
  const nodeBin = options.nodeExecPath || '/usr/local/bin/node';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key><string>local.godx.server</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${nodeBin}</string>`,
    `    <string>${path.join(options.projectRoot, 'server.ts')}</string>`,
    '  </array>',
    `  <key>WorkingDirectory</key><string>${options.projectRoot}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HOST</key><string>127.0.0.1</string>',
    '    <key>PORT</key><string>3000</string>',
    '    <key>DISABLE_HMR</key><string>true</string>',
    '  </dict>',
    '  <key>RunAtLoad</key><false/>',
    `  <key>StandardOutPath</key><string>${options.logFile}</string>`,
    `  <key>StandardErrorPath</key><string>${options.logFile}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export interface UniversalInstallOptions {
  projectRoot: string;
  mode?: InstallMode;
  host?: string;
  port?: number;
  env?: NodeJS.ProcessEnv;
  writer?: OutputWriter;
  skipDeps?: boolean;
  noStart?: boolean;
  installService?: boolean;
  approvePrivileged?: boolean;
  serviceTargetPath?: string;
  allowPrereleaseNode?: boolean;
  platformOverride?: NodeJS.Platform | string;
  archOverride?: string;
  nodeVersionOverride?: string;
  pythonVersionOverride?: string | null;
  npmVersionOverride?: string | null;
  installDepsFn?: () => Promise<number>;
  startServerFn?: () => Promise<{ ok: boolean; error?: string; url: string }>;
}

export interface UniversalInstallResult {
  ok: boolean;
  exitCode: number;
  mode: InstallMode;
  stepsCompleted: number;
  totalSteps: number;
  profile: SystemProfile;
  envResult?: SecureEnvGenerationResult;
  dashboardUrl: string;
  logFile: string;
  serviceFileWritten?: string;
  backupId?: string;
  failure?: {
    step: string;
    whatFailed: string;
    probableCause: string;
    diagnosticLog: string;
    recoveryCommand: string;
  };
}

function appendInstallAudit(runtimeDir: string, entry: Record<string, unknown>): void {
  try {
    fs.mkdirSync(runtimeDir, { recursive: true });
    const auditFile = path.join(runtimeDir, 'install-audit.jsonl');
    const safeLine = redactSecrets(
      JSON.stringify({ timestamp: new Date().toISOString(), ...entry })
    );
    fs.appendFileSync(auditFile, `${safeLine}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Non-fatal
  }
}

function writeBeginnerFailure(
  writer: OutputWriter,
  s: ReturnType<typeof createStyler>,
  failure: NonNullable<UniversalInstallResult['failure']>
): void {
  writer.write(
    [
      '',
      `  ${s.red('[FAIL]')} ${s.bold(failure.whatFailed)}`,
      `    ${s.yellow('Probable cause :')} ${failure.probableCause}`,
      `    ${s.dim('Diagnostic log :')} ${failure.diagnosticLog}`,
      `    ${s.cyan('Safe recovery  :')} ${failure.recoveryCommand}`,
      '',
    ].join('\n')
  );
}

/**
 * Executes the 8-step GOD-X Universal Installer workflow cleanly integrated
 * with Phase 2 InstallerEngine, checks.ts, and serverControl.ts.
 */
export async function runUniversalInstall(
  options: UniversalInstallOptions
): Promise<UniversalInstallResult> {
  const env = options.env ?? process.env;
  const writer = options.writer ?? process.stdout;
  const caps = detectTerminalCapabilities(writer, env);
  const s = createStyler(caps.useColor);
  const mode: InstallMode = options.mode ?? 'laptop';
  const runtimeDir = resolveRuntimeDir({ env });
  const logFile = getLogFilePath(runtimeDir);
  const totalSteps = 8;
  let stepsCompleted = 0;

  const targetHost = options.host || DEFAULT_LOCAL_BIND_HOST;
  const targetPort = options.port ?? DEFAULT_LISTEN_PORT;
  const dashboardUrl = `http://${targetHost}:${targetPort}`;

  const printStep = (index: number, label: string, status: 'DONE' | 'WARN' | 'FAIL', detail?: string) => {
    const padded = label.padEnd(32, ' ');
    const badge =
      status === 'DONE'
        ? s.green('DONE')
        : status === 'WARN'
          ? s.yellow('WARN')
          : s.red('FAIL');
    const suffix = detail ? ` ${s.dim(`(${detail})`)}` : '';
    writer.write(`  [${index}/${totalSteps}] ${padded} ${badge}${suffix}\n`);
  };

  writer.write(`\n  ${s.bold(s.brightCyan('GOD-X UNIVERSAL INSTALLER'))} ${s.dim(`(mode: ${mode})`)}\n`);
  appendRuntimeLog(
    logFile,
    `\n--- [${new Date().toISOString()}] GOD-X Universal Install (mode=${mode}, root=${options.projectRoot}) ---\n`
  );

  // [1/8] Detecting operating system
  const profile = await detectSystemProfile({
    projectRoot: options.projectRoot,
    env,
    platformOverride: options.platformOverride,
    archOverride: options.archOverride,
    nodeVersionOverride: options.nodeVersionOverride,
    pythonVersionOverride: options.pythonVersionOverride,
    npmVersionOverride: options.npmVersionOverride,
  });

  if (!profile.supported) {
    printStep(1, 'Detecting operating system', 'FAIL', `${profile.osName} / ${profile.arch}`);
    const failure = {
      step: '[1/8] Detecting operating system',
      whatFailed: `Unsupported platform detected (${profile.osName}, ${profile.arch}).`,
      probableCause: profile.unsupportedReason || 'Operating system or CPU architecture is not supported.',
      diagnosticLog: logFile,
      recoveryCommand: 'Install GOD-X on a supported 64-bit Windows 10/11, Linux (Ubuntu/Debian/etc.), or macOS host.',
    };
    appendRuntimeLog(logFile, `[INSTALL] FAIL step=1 reason=${failure.probableCause}\n`);
    writeBeginnerFailure(writer, s, failure);
    return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, dashboardUrl, logFile, failure };
  }
  stepsCompleted = 1;
  printStep(1, 'Detecting operating system', 'DONE', `${profile.osName} · ${profile.archLabel}`);

  // [2/8] Checking system compatibility (runtime range, RAM, disk, permissions)
  const compatIssues: string[] = [];
  if (profile.runtimeCompatibility.nodeStatus === 'unsupported') {
    compatIssues.push(profile.runtimeCompatibility.nodeMessage);
  } else if (
    profile.runtimeCompatibility.nodeStatus === 'warning-below-recommended' &&
    !options.allowPrereleaseNode
  ) {
    compatIssues.push(profile.runtimeCompatibility.nodeMessage);
  }
  if (!profile.writePermissionOk) {
    compatIssues.push(`No write permission in ${options.projectRoot}.`);
  }
  if (profile.availableDiskBytes !== null && profile.availableDiskBytes < MIN_INSTALL_DISK_BYTES) {
    compatIssues.push('Less than 250 MB free disk space available.');
  }
  if (profile.totalMemoryBytes < MIN_INSTALL_RAM_BYTES) {
    compatIssues.push('Less than 512 MB system RAM detected.');
  }

  if (compatIssues.length > 0) {
    printStep(2, 'Checking system compatibility', 'FAIL');
    const failure = {
      step: '[2/8] Checking system compatibility',
      whatFailed: 'System or Node.js runtime compatibility check failed.',
      probableCause: compatIssues.join(' '),
      diagnosticLog: logFile,
      recoveryCommand:
        'Install Node.js 22.13+ LTS (or 24.x LTS) manually without modifying system files automatically, then re-run `godx install`.',
    };
    appendRuntimeLog(logFile, `[INSTALL] FAIL step=2 reason=${redactSecrets(failure.probableCause)}\n`);
    writeBeginnerFailure(writer, s, failure);
    return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, dashboardUrl, logFile, failure };
  }

  const nodeWarn =
    profile.runtimeCompatibility.nodeStatus === 'warning-prerelease' ||
    profile.runtimeCompatibility.nodeStatus === 'warning-below-recommended';
  stepsCompleted = 2;
  printStep(
    2,
    'Checking system compatibility',
    nodeWarn ? 'WARN' : 'DONE',
    `Node v${profile.runtimeCompatibility.nodeVersion}${nodeWarn ? ' — LTS 22.13+ recommended' : ''}`
  );

  // [3/8] Checking dependencies (Phase 2 InstallerEngine detection + package manager)
  const registry = new ServerTargetRegistry({ projectRoot: options.projectRoot, env });
  const installerEngine = new InstallerEngine(registry);
  const depCheck = checkRequiredDependencies(options.projectRoot);
  const existingAppCheck = await installerEngine.detectTarget('local-godx-host', 'god-x');

  if (!depCheck.ok) {
    if (options.skipDeps) {
      printStep(3, 'Checking dependencies', 'FAIL', `Missing: ${depCheck.missing.join(', ')}`);
      const failure = {
        step: '[3/8] Checking dependencies',
        whatFailed: `Missing required packages: ${depCheck.missing.join(', ')}.`,
        probableCause: 'Dependencies are not installed in node_modules and --skip-deps was specified.',
        diagnosticLog: logFile,
        recoveryCommand: 'Run `godx install` (or `npm install`) to install required packages.',
      };
      appendRuntimeLog(logFile, `[INSTALL] FAIL step=3 reason=${failure.whatFailed}\n`);
      writeBeginnerFailure(writer, s, failure);
      return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, dashboardUrl, logFile, failure };
    }

    if (!profile.npmVersion && !profile.bunVersion && !options.installDepsFn) {
      printStep(3, 'Checking dependencies', 'FAIL', 'npm not found');
      const failure = {
        step: '[3/8] Checking dependencies',
        whatFailed: 'No supported Node package manager (npm or bun) was found on PATH.',
        probableCause: 'Node.js was installed without npm or PATH is not configured.',
        diagnosticLog: logFile,
        recoveryCommand: 'Install Node.js 22.13+ LTS (which bundles npm), open a new terminal, and run `godx install`.',
      };
      appendRuntimeLog(logFile, `[INSTALL] FAIL step=3 reason=${failure.whatFailed}\n`);
      writeBeginnerFailure(writer, s, failure);
      return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, dashboardUrl, logFile, failure };
    }

    const installExit = options.installDepsFn
      ? await options.installDepsFn()
      : await runNpmLifecycleTask(
          options.projectRoot,
          'Installing GOD-X dependencies (preserving bun.lock)',
          ['install', '--no-package-lock'],
          writer,
          env
        );
    if (installExit !== 0) {
      printStep(3, 'Checking dependencies', 'FAIL', `exit code ${installExit}`);
      const failure = {
        step: '[3/8] Checking dependencies',
        whatFailed: 'Dependency installation did not complete successfully.',
        probableCause: 'Network interruption, registry timeout, or incompatible Node.js version.',
        diagnosticLog: logFile,
        recoveryCommand: 'Run `godx doctor` to check Node/npm versions, then retry `godx install`.',
      };
      appendRuntimeLog(logFile, `[INSTALL] FAIL step=3 exitCode=${installExit}\n`);
      writeBeginnerFailure(writer, s, failure);
      return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, dashboardUrl, logFile, failure };
    }
  }
  stepsCompleted = 3;
  printStep(
    3,
    'Checking dependencies',
    'DONE',
    existingAppCheck.inventory.state === 'healthy'
      ? 'existing healthy installation preserved'
      : `lockfile strategy: ${profile.lockfileStrategy}`
  );

  // [4/8] Preparing installation (required GOD-X runtime directories & optional server service approval gate)
  try {
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(path.join(runtimeDir, 'backups'), { recursive: true });
  } catch (err) {
    printStep(4, 'Preparing installation', 'FAIL');
    const failure = {
      step: '[4/8] Preparing installation',
      whatFailed: 'Failed to create GOD-X runtime directories.',
      probableCause: err instanceof Error ? err.message : 'Filesystem permission denied.',
      diagnosticLog: logFile,
      recoveryCommand: `Check write permissions for ${runtimeDir} or set GOD_RUNTIME_DIR to a writable folder.`,
    };
    appendRuntimeLog(logFile, `[INSTALL] FAIL step=4 reason=${redactSecrets(failure.probableCause)}\n`);
    writeBeginnerFailure(writer, s, failure);
    return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, dashboardUrl, logFile, failure };
  }

  let serviceFileWritten: string | undefined;
  if (mode === 'server' && options.installService) {
    const targetServicePath =
      options.serviceTargetPath || '/etc/systemd/system/god-x.service';
    const servicePreview = generateSystemdServiceUnit({
      projectRoot: options.projectRoot,
      user: env.USER || os.userInfo().username || 'godx',
      port: targetPort,
    });
    if (!options.approvePrivileged) {
      printStep(4, 'Preparing installation', 'FAIL', 'privileged approval required');
      const failure = {
        step: '[4/8] Preparing installation',
        whatFailed: `System service installation at ${targetServicePath} requires explicit administrator approval.`,
        probableCause:
          'GOD-X never installs system-wide services or makes privileged changes without showing what will change and receiving explicit approval.',
        diagnosticLog: logFile,
        recoveryCommand:
          'Review the systemd unit preview in the log or re-run with `--mode server --install-service --approve-privileged` as an authorized administrator.',
      };
      appendRuntimeLog(
        logFile,
        `[INSTALL] BLOCKED privileged service install (${targetServicePath}); preview:\n${servicePreview}\n`
      );
      appendInstallAudit(runtimeDir, {
        action: 'systemd-service-install',
        status: 'blocked-awaiting-approval',
        targetServicePath,
      });
      writeBeginnerFailure(writer, s, failure);
      return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, dashboardUrl, logFile, failure };
    }

    try {
      fs.mkdirSync(path.dirname(targetServicePath), { recursive: true });
      fs.writeFileSync(targetServicePath, servicePreview, { encoding: 'utf8', mode: 0o644 });
      serviceFileWritten = targetServicePath;
      appendInstallAudit(runtimeDir, {
        action: 'systemd-service-install',
        status: 'written',
        targetServicePath,
      });
    } catch (err) {
      printStep(4, 'Preparing installation', 'FAIL', 'cannot write service file');
      const failure = {
        step: '[4/8] Preparing installation',
        whatFailed: `Could not write systemd unit file at ${targetServicePath}.`,
        probableCause: err instanceof Error ? err.message : 'Insufficient permissions.',
        diagnosticLog: logFile,
        recoveryCommand: 'Run without `--install-service` for user-scoped Server mode, or run with authorized sudo privileges.',
      };
      appendRuntimeLog(logFile, `[INSTALL] FAIL step=4 serviceWriteError=${redactSecrets(failure.probableCause)}\n`);
      writeBeginnerFailure(writer, s, failure);
      return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, dashboardUrl, logFile, failure };
    }
  }
  stepsCompleted = 4;
  printStep(4, 'Preparing installation', 'DONE', `runtime dir: ${runtimeDir}`);

  // [5/8] Configuring GOD-X (secure local .env generation with existing key preservation)
  const envResult = ensureSecureLocalEnv({
    projectRoot: options.projectRoot,
    mode,
    host: targetHost,
    port: targetPort,
    platform:
      options.platformOverride === 'win32'
        ? 'win32'
        : options.platformOverride === 'darwin'
          ? 'darwin'
          : options.platformOverride === 'linux'
            ? 'linux'
            : process.platform,
  });

  if (!envResult.ok) {
    printStep(5, 'Configuring GOD-X', 'FAIL');
    const failure = {
      step: '[5/8] Configuring GOD-X',
      whatFailed: 'Environment configuration validation failed.',
      probableCause: envResult.issues.join(' '),
      diagnosticLog: logFile,
      recoveryCommand: 'Check `.env` for valid HOST (127.0.0.1) and PORT (1-65535), then run `godx doctor`.',
    };
    appendRuntimeLog(logFile, `[INSTALL] FAIL step=5 issues=${redactSecrets(failure.probableCause)}\n`);
    writeBeginnerFailure(writer, s, failure);
    return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, envResult, dashboardUrl, logFile, failure };
  }
  stepsCompleted = 5;
  printStep(
    5,
    'Configuring GOD-X',
    'DONE',
    envResult.created ? 'created secure .env (127.0.0.1)' : 'preserved existing .env'
  );

  // [6/8] Validating security (loopback bind, secret file permissions, /api/health route, no auto public exposure)
  const healthRoute = verifyHealthRouteDefined(options.projectRoot);
  if (!healthRoute.exists || !envResult.permissionsRestricted) {
    printStep(6, 'Validating security', 'FAIL');
    const failure = {
      step: '[6/8] Validating security',
      whatFailed: 'Security & server entrypoint validation failed.',
      probableCause: !healthRoute.exists
        ? healthRoute.detail
        : 'Could not verify restrictive permissions on .env.',
      diagnosticLog: logFile,
      recoveryCommand: 'Verify repository integrity (server.ts) and set `chmod 600 .env`, then run `godx doctor`.',
    };
    appendRuntimeLog(logFile, `[INSTALL] FAIL step=6 reason=${failure.probableCause}\n`);
    writeBeginnerFailure(writer, s, failure);
    return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, envResult, dashboardUrl, logFile, failure };
  }
  stepsCompleted = 6;
  printStep(6, 'Validating security', 'DONE', `bind ${envResult.bindHost}:${envResult.bindPort}, .env restricted`);

  // [7/8] Testing runtime (port availability / existing healthy listener check)
  const portBusy = await isTcpPortOpen(envResult.bindHost, envResult.bindPort, 500);
  const existingHealth = portBusy ? await probeGodxHealth(dashboardUrl, 1500) : null;
  if (portBusy && !existingHealth?.healthy) {
    printStep(7, 'Testing runtime', 'FAIL', `port ${envResult.bindPort} in use`);
    const failure = {
      step: '[7/8] Testing runtime',
      whatFailed: `Local port ${envResult.bindPort} is already occupied by another process.`,
      probableCause: 'Another application or stale process is listening on the configured port.',
      diagnosticLog: logFile,
      recoveryCommand: `Re-run with a free port: \`godx install --port ${envResult.bindPort === 3000 ? 3001 : envResult.bindPort + 1}\`.`,
    };
    appendRuntimeLog(logFile, `[INSTALL] FAIL step=7 reason=${failure.whatFailed}\n`);
    writeBeginnerFailure(writer, s, failure);
    return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, envResult, dashboardUrl, logFile, failure };
  }
  stepsCompleted = 7;
  printStep(
    7,
    'Testing runtime',
    'DONE',
    existingHealth?.healthy ? 'existing GOD-X instance healthy' : `port ${envResult.bindPort} ready`
  );

  // [8/8] Verifying health (start & verify only when not --no-start, or verify live /api/health if already running)
  if (!options.noStart) {
    if (existingHealth?.healthy) {
      stepsCompleted = 8;
      printStep(8, 'Verifying health', 'DONE', `HTTP 200 READY at ${dashboardUrl}/api/health`);
    } else if (options.startServerFn) {
      const started = await options.startServerFn();
      if (!started.ok) {
        printStep(8, 'Verifying health', 'FAIL');
        const failure = {
          step: '[8/8] Verifying health',
          whatFailed: 'GOD-X server failed post-install health verification.',
          probableCause: started.error || 'Server process exited or /api/health did not respond HTTP 200.',
          diagnosticLog: logFile,
          recoveryCommand: 'Run `godx start --foreground --no-browser` to inspect live startup diagnostics.',
        };
        appendRuntimeLog(logFile, `[INSTALL] FAIL step=8 reason=${redactSecrets(failure.probableCause)}\n`);
        writeBeginnerFailure(writer, s, failure);
        return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, envResult, dashboardUrl, logFile, failure };
      }
      stepsCompleted = 8;
      printStep(8, 'Verifying health', 'DONE', `verified at ${started.url}/api/health`);
    } else {
      const startRes = await startGodxServer({
        projectRoot: options.projectRoot,
        host: envResult.bindHost,
        port: envResult.bindPort,
        noBrowser: true,
        detach: true,
        env,
        writer: { write: () => {} },
      });
      if (startRes.exitCode !== 0) {
        printStep(8, 'Verifying health', 'FAIL');
        const failure = {
          step: '[8/8] Verifying health',
          whatFailed: 'GOD-X server did not pass live /api/health verification.',
          probableCause: startRes.error || startRes.terminationReason || 'Startup failure.',
          diagnosticLog: logFile,
          recoveryCommand: 'Run `godx start --foreground --no-browser` and `godx logs` to diagnose.',
        };
        appendRuntimeLog(logFile, `[INSTALL] FAIL step=8 reason=${redactSecrets(failure.probableCause)}\n`);
        writeBeginnerFailure(writer, s, failure);
        return { ok: false, exitCode: 1, mode, stepsCompleted, totalSteps, profile, envResult, dashboardUrl, logFile, failure };
      }
      stepsCompleted = 8;
      printStep(8, 'Verifying health', 'DONE', `PID ${startRes.pid} · HTTP 200 READY`);
    }
  } else {
    stepsCompleted = 8;
    printStep(8, 'Verifying health', 'DONE', 'configuration verified (--no-start)');
  }

  appendInstallAudit(runtimeDir, {
    action: 'universal-install',
    status: 'succeeded',
    mode,
    platform: profile.osName,
    arch: profile.arch,
    bind: `${envResult.bindHost}:${envResult.bindPort}`,
  });

  writer.write(
    [
      '',
      `  ${s.bold(s.green('Installation successful.'))}`,
      `  Run:`,
      `      ${s.cyan('godx doctor')}`,
      `      ${s.cyan('godx start')}`,
      `      ${s.cyan('godx status')}`,
      `  Local dashboard:`,
      `      ${s.bold(dashboardUrl)}`,
      ...(mode === 'development'
        ? [
            `  Development commands:`,
            `      ${s.dim('npm run dev   | npm test   | npm run lint   | npm run build')}`,
          ]
        : []),
      '',
    ].join('\n')
  );

  return {
    ok: true,
    exitCode: 0,
    mode,
    stepsCompleted,
    totalSteps,
    profile,
    envResult,
    dashboardUrl,
    logFile,
    serviceFileWritten,
  };
}

// ============================================================================
// SAFE UPDATE & ROLLBACK
// ============================================================================

export interface SafeUpdateOptions {
  projectRoot: string;
  sourceDir: string;
  manifestPath: string;
  env?: NodeJS.ProcessEnv;
  verifyAfterUpdateFn?: () => Promise<boolean>;
}

export interface SafeUpdateResult {
  ok: boolean;
  backupId?: string;
  backupDir?: string;
  updatedFiles: string[];
  rolledBack: boolean;
  error?: string;
}

/**
 * Safely updates GOD-X files from a verified local/extracted source directory
 * using a SHA-256 manifest, creating a full backup first and rolling back
 * automatically if verification fails. Never overwrites `.env` or `bun.lock`
 * unless explicitly verified in the manifest, and blocks path traversal.
 */
export async function runSafeUpdate(options: SafeUpdateOptions): Promise<SafeUpdateResult> {
  const env = options.env ?? process.env;
  const runtimeDir = resolveRuntimeDir({ env });
  const backupsRoot = path.join(runtimeDir, 'backups');
  fs.mkdirSync(backupsRoot, { recursive: true });

  if (!fs.existsSync(options.sourceDir) || !fs.statSync(options.sourceDir).isDirectory()) {
    return {
      ok: false,
      updatedFiles: [],
      rolledBack: false,
      error: `Update source directory not found: ${options.sourceDir}`,
    };
  }
  if (!fs.existsSync(options.manifestPath)) {
    return {
      ok: false,
      updatedFiles: [],
      rolledBack: false,
      error: `Update SHA-256 manifest not found: ${options.manifestPath}`,
    };
  }

  let checksums: Record<string, string>;
  try {
    checksums = parseChecksumManifest(fs.readFileSync(options.manifestPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      updatedFiles: [],
      rolledBack: false,
      error: `Invalid manifest format: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const entries = Object.keys(checksums);
  if (entries.length === 0) {
    return {
      ok: false,
      updatedFiles: [],
      rolledBack: false,
      error: 'Checksum manifest contains no verifiable file entries.',
    };
  }

  // 1. Verify EVERY file in the manifest BEFORE touching the target installation
  const resolvedRoot = path.resolve(options.projectRoot);
  const resolvedSource = path.resolve(options.sourceDir);
  for (const relPath of entries) {
    if (
      relPath.includes('..') ||
      path.isAbsolute(relPath) ||
      relPath === '.env' ||
      relPath.startsWith('.env.')
    ) {
      return {
        ok: false,
        updatedFiles: [],
        rolledBack: false,
        error: `Rejected unsafe or protected update path "${relPath}".`,
      };
    }
    const srcFile = path.resolve(resolvedSource, relPath);
    if (!srcFile.startsWith(resolvedSource + path.sep)) {
      return {
        ok: false,
        updatedFiles: [],
        rolledBack: false,
        error: `Path traversal blocked for "${relPath}".`,
      };
    }
    const check = verifyArtifactAgainstManifest(srcFile, options.manifestPath, relPath);
    if (!check.ok) {
      return {
        ok: false,
        updatedFiles: [],
        rolledBack: false,
        error: check.error,
      };
    }
  }

  // 2. Snapshot existing files into a timestamped backup directory
  const backupId = `upd-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const backupDir = path.join(backupsRoot, backupId);
  fs.mkdirSync(backupDir, { recursive: true });
  const backupMeta: {
    backupId: string;
    projectRoot: string;
    createdAtIso: string;
    existedBefore: string[];
    createdDuringUpdate: string[];
  } = {
    backupId,
    projectRoot: resolvedRoot,
    createdAtIso: new Date().toISOString(),
    existedBefore: [],
    createdDuringUpdate: [],
  };

  for (const relPath of entries) {
    const destFile = path.resolve(resolvedRoot, relPath);
    if (fs.existsSync(destFile)) {
      const backupCopy = path.join(backupDir, 'files', relPath);
      fs.mkdirSync(path.dirname(backupCopy), { recursive: true });
      fs.copyFileSync(destFile, backupCopy);
      backupMeta.existedBefore.push(relPath);
    } else {
      backupMeta.createdDuringUpdate.push(relPath);
    }
  }
  fs.writeFileSync(
    path.join(backupDir, 'backup-meta.json'),
    JSON.stringify(backupMeta, null, 2),
    'utf8'
  );

  // 3. Apply verified files
  const updatedFiles: string[] = [];
  try {
    for (const relPath of entries) {
      const srcFile = path.resolve(resolvedSource, relPath);
      const destFile = path.resolve(resolvedRoot, relPath);
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      fs.copyFileSync(srcFile, destFile);
      updatedFiles.push(relPath);
    }

    // 4. Verify post-update state (default: verify package.json & server.ts /api/health route)
    const verified = options.verifyAfterUpdateFn
      ? await options.verifyAfterUpdateFn()
      : verifyHealthRouteDefined(resolvedRoot).exists;

    if (!verified) {
      const rb = rollbackSafeUpdate({ backupId, env });
      appendInstallAudit(runtimeDir, {
        action: 'update',
        status: 'failed-and-rolled-back',
        backupId,
        restored: rb.restoredFiles.length,
      });
      return {
        ok: false,
        backupId,
        backupDir,
        updatedFiles,
        rolledBack: rb.ok,
        error: 'Post-update verification failed; original files were automatically restored.',
      };
    }

    appendInstallAudit(runtimeDir, {
      action: 'update',
      status: 'verified',
      backupId,
      updatedCount: updatedFiles.length,
    });
    return { ok: true, backupId, backupDir, updatedFiles, rolledBack: false };
  } catch (err) {
    const rb = rollbackSafeUpdate({ backupId, env });
    return {
      ok: false,
      backupId,
      backupDir,
      updatedFiles,
      rolledBack: rb.ok,
      error: `Update failed (${err instanceof Error ? err.message : String(err)}); rollback ${rb.ok ? 'succeeded' : 'failed'}.`,
    };
  }
}

export function rollbackSafeUpdate(options: {
  backupId: string;
  env?: NodeJS.ProcessEnv;
}): { ok: boolean; restoredFiles: string[]; removedNewFiles: string[]; error?: string } {
  const env = options.env ?? process.env;
  if (!/^[a-zA-Z0-9._-]+$/.test(options.backupId)) {
    return { ok: false, restoredFiles: [], removedNewFiles: [], error: 'Invalid backupId format.' };
  }
  const runtimeDir = resolveRuntimeDir({ env });
  const backupDir = path.join(runtimeDir, 'backups', options.backupId);
  const metaPath = path.join(backupDir, 'backup-meta.json');
  if (!fs.existsSync(metaPath)) {
    return {
      ok: false,
      restoredFiles: [],
      removedNewFiles: [],
      error: `Update backup "${options.backupId}" not found.`,
    };
  }

  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
    projectRoot: string;
    existedBefore: string[];
    createdDuringUpdate: string[];
  };
  const restoredFiles: string[] = [];
  const removedNewFiles: string[] = [];

  for (const relPath of meta.existedBefore) {
    const backupCopy = path.join(backupDir, 'files', relPath);
    const destFile = path.resolve(meta.projectRoot, relPath);
    if (fs.existsSync(backupCopy)) {
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      fs.copyFileSync(backupCopy, destFile);
      restoredFiles.push(relPath);
    }
  }
  for (const relPath of meta.createdDuringUpdate) {
    const destFile = path.resolve(meta.projectRoot, relPath);
    if (fs.existsSync(destFile)) {
      fs.unlinkSync(destFile);
      removedNewFiles.push(relPath);
    }
  }

  appendInstallAudit(runtimeDir, {
    action: 'update-rollback',
    status: 'rolled-back',
    backupId: options.backupId,
    restoredCount: restoredFiles.length,
    removedCount: removedNewFiles.length,
  });

  return { ok: true, restoredFiles, removedNewFiles };
}

// ============================================================================
// SAFE UNINSTALL WITH USER-DATA PROTECTION
// ============================================================================

export interface UninstallPlan {
  projectRoot: string;
  runtimeDir: string;
  willRemove: string[];
  willPreserveUserData: string[];
  serverCurrentlyRunning: boolean;
}

export function planSafeUninstall(options: {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  purgeUserData?: boolean;
}): UninstallPlan {
  const env = options.env ?? process.env;
  const runtimeDir = resolveRuntimeDir({ env });
  const state = readServerState(runtimeDir);
  const serverCurrentlyRunning = Boolean(state && isProcessAlive(state.pid));

  const willRemove: string[] = [];
  const willPreserveUserData: string[] = [];

  const removableCandidates = [
    path.join(options.projectRoot, 'dist'),
    path.join(runtimeDir, 'server-state.json'),
  ];
  for (const p of removableCandidates) {
    if (fs.existsSync(p)) willRemove.push(p);
  }

  const userDataCandidates = [
    path.join(options.projectRoot, '.env'),
    path.join(runtimeDir, 'backups'),
    path.join(runtimeDir, 'install-audit.jsonl'),
    path.join(runtimeDir, 'godx-server.log'),
  ];
  for (const p of userDataCandidates) {
    if (!fs.existsSync(p)) continue;
    if (options.purgeUserData) {
      willRemove.push(p);
    } else {
      willPreserveUserData.push(p);
    }
  }

  return {
    projectRoot: options.projectRoot,
    runtimeDir,
    willRemove,
    willPreserveUserData,
    serverCurrentlyRunning,
  };
}

export async function runSafeUninstall(options: {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  confirmed: boolean;
  purgeUserData?: boolean;
  writer?: OutputWriter;
}): Promise<{
  ok: boolean;
  requiresConfirmation?: boolean;
  removed: string[];
  preservedUserData: string[];
  error?: string;
}> {
  const env = options.env ?? process.env;
  const plan = planSafeUninstall({
    projectRoot: options.projectRoot,
    env,
    purgeUserData: options.purgeUserData,
  });

  if (!options.confirmed) {
    return {
      ok: false,
      requiresConfirmation: true,
      removed: [],
      preservedUserData: plan.willPreserveUserData,
      error:
        'Uninstall requires explicit confirmation. Re-run with `--confirm-uninstall` after reviewing the items to remove.',
    };
  }

  if (plan.serverCurrentlyRunning) {
    await stopGodxServer({ env, writer: options.writer ?? { write: () => {} } });
  }
  clearServerState(plan.runtimeDir);

  const removed: string[] = [];
  for (const target of plan.willRemove) {
    try {
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
        removed.push(target);
      }
    } catch {
      // Continue safely
    }
  }

  if (!options.purgeUserData) {
    appendInstallAudit(plan.runtimeDir, {
      action: 'uninstall',
      status: 'completed-user-data-preserved',
      removedCount: removed.length,
      preservedCount: plan.willPreserveUserData.length,
    });
  }

  return {
    ok: true,
    removed,
    preservedUserData: plan.willPreserveUserData,
  };
}

// ============================================================================
// CLI REPAIR (PHASE 2 REMEDIATION EXECUTOR INTEGRATION)
// ============================================================================

export async function runCliRepair(options: {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  apply?: boolean;
  approve?: boolean;
  rollbackJobId?: string;
  requireLiveHealth?: boolean;
  enableAiEnrichment?: boolean;
}): Promise<{
  ok: boolean;
  mode: 'diagnose' | 'apply' | 'rollback';
  planId?: string;
  findingsCount: number;
  proposedActionsCount: number;
  summary: string;
  findings: Array<{ severity: string; title: string; probableCause: string }>;
  actions: Array<{ id: string; type: string; risk: string; description: string; requiresApproval: boolean }>;
  jobStatus?: string;
  jobId?: string;
  error?: string;
}> {
  const env = options.env ?? process.env;
  const registry = new ServerTargetRegistry({ projectRoot: options.projectRoot, env });
  const executor = new RemediationExecutor(registry);

  if (options.rollbackJobId) {
    const rb = executor.rollbackJob({ jobId: options.rollbackJobId, actor: 'cli-operator' });
    return {
      ok: rb.ok,
      mode: 'rollback',
      findingsCount: 0,
      proposedActionsCount: 0,
      summary: rb.ok
        ? `Rolled back repair job ${options.rollbackJobId} (restored ${rb.restoredFiles.length} file(s)).`
        : rb.error || 'Rollback failed.',
      findings: [],
      actions: [],
      jobId: options.rollbackJobId,
      error: rb.ok ? undefined : rb.error,
    };
  }

  const { plan } = await executor.diagnoseTarget({
    targetId: 'local-godx-host',
    application: 'god-x',
    actor: 'cli-operator',
    enableAiEnrichment: options.enableAiEnrichment ?? false,
  });

  const mappedFindings = plan.findings.map((f) => ({
    severity: f.severity,
    title: f.title,
    probableCause: f.probableCause,
  }));
  const mappedActions = plan.actions.map((a) => ({
    id: a.id,
    type: a.type,
    risk: a.risk,
    description: a.description,
    requiresApproval: a.requiresApproval,
  }));

  if (!options.apply) {
    return {
      ok: true,
      mode: 'diagnose',
      planId: plan.id,
      findingsCount: mappedFindings.length,
      proposedActionsCount: mappedActions.length,
      summary: plan.explanation.whatFailed,
      findings: mappedFindings,
      actions: mappedActions,
    };
  }

  if (plan.actions.length === 0) {
    return {
      ok: true,
      mode: 'apply',
      planId: plan.id,
      findingsCount: mappedFindings.length,
      proposedActionsCount: 0,
      summary: 'No remediation actions required.',
      findings: mappedFindings,
      actions: mappedActions,
      jobStatus: 'verified',
    };
  }

  if (options.approve) {
    executor.approvePlan({ planId: plan.id, actor: 'cli-operator' });
  }

  try {
    const job = await executor.executePlan({
      planId: plan.id,
      actor: 'cli-operator',
      requireLiveHealth: options.requireLiveHealth ?? false,
    });
    return {
      ok: job.status === 'verified',
      mode: 'apply',
      planId: plan.id,
      findingsCount: mappedFindings.length,
      proposedActionsCount: mappedActions.length,
      summary: job.status === 'verified' ? 'Repair verified cleanly.' : job.error || 'Repair verification failed.',
      findings: mappedFindings,
      actions: mappedActions,
      jobStatus: job.status,
      jobId: job.id,
      error: job.status === 'verified' ? undefined : job.error,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mode: 'apply',
      planId: plan.id,
      findingsCount: mappedFindings.length,
      proposedActionsCount: mappedActions.length,
      summary: msg,
      findings: mappedFindings,
      actions: mappedActions,
      error: msg,
    };
  }
}

export function resolveInstalledVersionSummary(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env
): {
  name: string;
  installedVersion: string;
  supportedNodeRange: string;
  supportedPythonRange: string;
  nodeVersion: string;
  npmVersion: string;
  lockfileStrategy: string;
  availableUpdateNote: string;
} {
  const meta = readPackageMeta(projectRoot);
  const npmProbe = probeNpmVersion(projectRoot, { env });
  const compat = evaluateRuntimeCompatibility(projectRoot);
  const lockfileStrategy = fs.existsSync(path.join(projectRoot, 'bun.lock'))
    ? 'bun.lock (preserved) + npm'
    : fs.existsSync(path.join(projectRoot, 'package-lock.json'))
      ? 'package-lock.json + npm'
      : 'npm';

  return {
    name: meta.name,
    installedVersion: meta.version,
    supportedNodeRange: compat.nodeSupportedRange,
    supportedPythonRange: compat.pythonRecommendedRange,
    nodeVersion: compat.nodeVersion,
    npmVersion: npmProbe.version || 'unavailable',
    lockfileStrategy,
    availableUpdateNote: env.GOD_RELEASE_MANIFEST_URL
      ? `Configured release manifest: ${env.GOD_RELEASE_MANIFEST_URL}`
      : 'No remote release manifest configured (offline/local source mode).',
  };
}
