import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeCli } from './commands.ts';
import {
  detectSystemProfile,
  ensureSecureLocalEnv,
  generateLaunchdPlist,
  generateSystemdServiceUnit,
  parseChecksumManifest,
  planSafeUninstall,
  resolveInstalledVersionSummary,
  rollbackSafeUpdate,
  runCliRepair,
  runSafeUninstall,
  runSafeUpdate,
  runUniversalInstall,
  verifyArtifactAgainstManifest,
} from './universalInstaller.ts';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Text(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function createFakeWorkspace(options?: {
  withNodeModules?: boolean;
  withBunLock?: boolean;
  withServerTs?: boolean;
  existingEnv?: string;
}): string {
  const dir = createTempDir('godx-uni-ws-');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'god-x-test',
        version: '0.1.0',
        engines: { node: '>=22.13.0 <25.0.0' },
        dependencies: {
          express: '^4.21.2',
          react: '^19.0.0',
        },
        devDependencies: {
          vite: '^6.2.0',
          tsx: '^4.21.0',
        },
      },
      null,
      2
    ),
    'utf8'
  );
  if (options?.withServerTs !== false) {
    fs.writeFileSync(
      path.join(dir, 'server.ts'),
      `import express from 'express';\nconst app = express();\napp.get('/api/health', (_req, res) => res.json({ status: 'ok' }));\n`,
      'utf8'
    );
  }
  if (options?.withBunLock !== false) {
    fs.writeFileSync(path.join(dir, 'bun.lock'), '{ "lockfileVersion": 1 }\n', 'utf8');
  }
  if (options?.withNodeModules !== false) {
    for (const pkg of ['express', 'react', 'vite', 'tsx', '@google/genai', 'dotenv']) {
      fs.mkdirSync(path.join(dir, 'node_modules', ...pkg.split('/')), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'node_modules', ...pkg.split('/'), 'package.json'),
        JSON.stringify({ name: pkg, version: '1.0.0' }),
        'utf8'
      );
    }
    fs.mkdirSync(path.join(dir, 'node_modules', 'tsx', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '// stub\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'node_modules', 'tsx', 'dist', 'loader.mjs'), '// stub\n', 'utf8');
  }
  if (options?.existingEnv !== undefined) {
    fs.writeFileSync(path.join(dir, '.env'), options.existingEnv, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }
  return dir;
}

function createMemoryWriter() {
  const chunks: string[] = [];
  return {
    writer: {
      isTTY: false,
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
    },
    text: () => chunks.join(''),
  };
}

// ---------------------------------------------------------------------------
// 1. Platform Detection (Simulated Windows/Linux/macOS + Live Linux Host)
// ---------------------------------------------------------------------------
test('Universal Installer: detects simulated Windows 10, Windows 11, Linux distros, macOS, and rejects unsupported OS', async () => {
  const ws = createFakeWorkspace();
  try {
    const win10 = await detectSystemProfile({
      projectRoot: ws,
      platformOverride: 'win32',
      archOverride: 'x64',
      osReleaseVersion: '10.0.19045',
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '11.3.0',
      bunVersionOverride: null,
      pythonVersionOverride: '3.12.4',
    });
    assert.equal(win10.platformFamily, 'windows');
    assert.equal(win10.osName, 'Windows 10');
    assert.equal(win10.supported, true);

    const win11 = await detectSystemProfile({
      projectRoot: ws,
      platformOverride: 'win32',
      archOverride: 'arm64',
      osReleaseVersion: '10.0.22631',
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '11.3.0',
      bunVersionOverride: null,
      pythonVersionOverride: null,
    });
    assert.equal(win11.platformFamily, 'windows');
    assert.equal(win11.osName, 'Windows 11');
    assert.equal(win11.supported, true);

    const winLegacy = await detectSystemProfile({
      projectRoot: ws,
      platformOverride: 'win32',
      archOverride: 'x64',
      osReleaseVersion: '6.1.7601',
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '11.3.0',
      bunVersionOverride: null,
      pythonVersionOverride: null,
    });
    assert.equal(winLegacy.supported, false);
    assert.match(winLegacy.unsupportedReason || '', /Windows 10 or Windows 11/i);

    const ubuntu = await detectSystemProfile({
      projectRoot: ws,
      platformOverride: 'linux',
      archOverride: 'x64',
      osReleaseContent: 'ID=ubuntu\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\nVERSION_ID="24.04"\n',
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      bunVersionOverride: null,
      pythonVersionOverride: '3.12.3',
    });
    assert.equal(ubuntu.platformFamily, 'linux');
    assert.equal(ubuntu.distroId, 'ubuntu');
    assert.equal(ubuntu.osName, 'Ubuntu 24.04.1 LTS');
    assert.equal(ubuntu.supported, true);

    const debian = await detectSystemProfile({
      projectRoot: ws,
      platformOverride: 'linux',
      archOverride: 'arm64',
      osReleaseContent: 'ID=debian\nPRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nVERSION_ID="12"\n',
      nodeVersionOverride: 'v24.0.0',
      npmVersionOverride: '11.0.0',
      bunVersionOverride: null,
      pythonVersionOverride: '3.11.9',
    });
    assert.equal(debian.distroId, 'debian');
    assert.equal(debian.supported, true);

    const macArm = await detectSystemProfile({
      projectRoot: ws,
      platformOverride: 'darwin',
      archOverride: 'arm64',
      osReleaseVersion: '24.2.0',
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      bunVersionOverride: '1.2.0',
      pythonVersionOverride: '3.12.0',
    });
    assert.equal(macArm.platformFamily, 'macos');
    assert.equal(macArm.osName, 'macOS (Apple Silicon)');
    assert.equal(macArm.archLabel, 'arm64 (Apple Silicon)');
    assert.equal(macArm.supported, true);

    const macIntel = await detectSystemProfile({
      projectRoot: ws,
      platformOverride: 'darwin',
      archOverride: 'x64',
      osReleaseVersion: '23.6.0',
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      bunVersionOverride: null,
      pythonVersionOverride: null,
    });
    assert.equal(macIntel.osName, 'macOS (Intel)');
    assert.equal(macIntel.supported, true);

    const unsupportedOs = await detectSystemProfile({
      projectRoot: ws,
      platformOverride: 'freebsd',
      archOverride: 'x64',
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      bunVersionOverride: null,
      pythonVersionOverride: null,
    });
    assert.equal(unsupportedOs.platformFamily, 'unsupported');
    assert.equal(unsupportedOs.supported, false);

    // Real live host detection (Linux x64 container)
    const liveHost = await detectSystemProfile({
      projectRoot: process.cwd(),
    });
    assert.equal(liveHost.rawPlatform, process.platform);
    assert.equal(liveHost.supported, true);
    assert.equal(liveHost.lockfileStrategy, 'bun.lock+npm');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. CPU Architecture Detection
// ---------------------------------------------------------------------------
test('Universal Installer: validates x64/arm64 and rejects unsupported CPU architectures', async () => {
  const ws = createFakeWorkspace();
  try {
    const ia32 = await detectSystemProfile({
      projectRoot: ws,
      platformOverride: 'linux',
      archOverride: 'ia32',
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      bunVersionOverride: null,
      pythonVersionOverride: null,
    });
    assert.equal(ia32.supported, false);
    assert.match(ia32.unsupportedReason || '', /architecture "ia32" is not supported/i);

    const mips = await detectSystemProfile({
      projectRoot: ws,
      platformOverride: 'linux',
      archOverride: 'mips',
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      bunVersionOverride: null,
      pythonVersionOverride: null,
    });
    assert.equal(mips.supported, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Runtime Compatibility Checks (Node.js & Optional Python)
// ---------------------------------------------------------------------------
test('Universal Installer: enforces dependency-derived Node.js range and warns safely on prerelease/alpha', async () => {
  const ws = createFakeWorkspace();
  const runtimeDir = createTempDir('godx-rt-compat-');
  try {
    // Unsupported Node 18 fails cleanly without modifying host runtimes
    const out18 = createMemoryWriter();
    const res18 = await runUniversalInstall({
      projectRoot: ws,
      mode: 'laptop',
      noStart: true,
      skipDeps: true,
      nodeVersionOverride: 'v18.20.4',
      npmVersionOverride: '10.8.2',
      pythonVersionOverride: '3.12.0',
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: out18.writer,
    });
    assert.equal(res18.ok, false);
    assert.equal(res18.stepsCompleted, 1);
    assert.match(out18.text(), /\[2\/8\] Checking system compatibility/);
    assert.match(out18.text(), /Safe recovery/i);
    assert.doesNotMatch(out18.text(), /at runUniversalInstall/);

    // Prerelease Node 27 alpha warns clearly and does not crash
    const out27 = createMemoryWriter();
    const res27 = await runUniversalInstall({
      projectRoot: ws,
      mode: 'laptop',
      noStart: true,
      skipDeps: true,
      nodeVersionOverride: 'v27.0.0-alpha.0.3.0',
      npmVersionOverride: '12.2.3',
      pythonVersionOverride: '3.15.0',
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: out27.writer,
    });
    assert.equal(res27.ok, true);
    assert.equal(res27.profile.runtimeCompatibility.nodeStatus, 'warning-prerelease');
    assert.equal(res27.profile.runtimeCompatibility.pythonStatus, 'warning-untested');
    assert.match(out27.text(), /WARN/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4, 5, 6. Missing Dependencies, Install Failure, & Interrupted Resume
// ---------------------------------------------------------------------------
test('Universal Installer: detects missing dependencies, fails cleanly without stack traces, and resumes cleanly', async () => {
  const ws = createFakeWorkspace({ withNodeModules: false });
  const runtimeDir = createTempDir('godx-rt-deps-');
  try {
    // 4. Missing deps with --skip-deps fails cleanly at [3/8]
    const outSkip = createMemoryWriter();
    const resSkip = await runUniversalInstall({
      projectRoot: ws,
      mode: 'laptop',
      skipDeps: true,
      noStart: true,
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      pythonVersionOverride: null,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: outSkip.writer,
    });
    assert.equal(resSkip.ok, false);
    assert.equal(resSkip.stepsCompleted, 2);
    assert.match(resSkip.failure?.whatFailed || '', /Missing required packages/i);
    assert.doesNotMatch(outSkip.text(), /Error:\s+.*\n\s+at /);

    // 5. Simulated interrupted dependency install (non-zero exit code)
    const outFail = createMemoryWriter();
    const resFail = await runUniversalInstall({
      projectRoot: ws,
      mode: 'laptop',
      noStart: true,
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      pythonVersionOverride: null,
      installDepsFn: async () => 130, // interrupted
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: outFail.writer,
    });
    assert.equal(resFail.ok, false);
    assert.equal(resFail.stepsCompleted, 2);
    assert.equal(fs.existsSync(path.join(ws, '.env')), false);

    // 6. Resume installation cleanly after interruption
    const outResume = createMemoryWriter();
    const resResume = await runUniversalInstall({
      projectRoot: ws,
      mode: 'laptop',
      noStart: true,
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      pythonVersionOverride: null,
      installDepsFn: async () => {
        for (const pkg of ['express', 'react', 'vite', 'tsx', '@google/genai', 'dotenv']) {
          fs.mkdirSync(path.join(ws, 'node_modules', ...pkg.split('/')), { recursive: true });
        }
        fs.mkdirSync(path.join(ws, 'node_modules', 'tsx', 'dist'), { recursive: true });
        fs.writeFileSync(path.join(ws, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '// stub\n', 'utf8');
        fs.writeFileSync(path.join(ws, 'node_modules', 'tsx', 'dist', 'loader.mjs'), '// stub\n', 'utf8');
        return 0;
      },
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: outResume.writer,
    });
    assert.equal(resResume.ok, true);
    assert.equal(resResume.stepsCompleted, 8);
    assert.match(outResume.text(), /Installation successful\./);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Download Checksum Verification (Valid, Invalid, Missing, Path Traversal)
// ---------------------------------------------------------------------------
test('Universal Installer: verifies SHA-256 manifests and fails closed on tampering or traversal', () => {
  const dir = createTempDir('godx-sha-');
  try {
    const artifactPath = path.join(dir, 'godx-release.tar.gz');
    const payload = 'verified-godx-release-payload-v0.1.0';
    fs.writeFileSync(artifactPath, payload, 'utf8');
    const digest = sha256Text(payload);

    // Valid SHA256SUMS manifest
    const sumsPath = path.join(dir, 'SHA256SUMS');
    fs.writeFileSync(sumsPath, `# Official checksums\n${digest}  godx-release.tar.gz\n`, 'utf8');
    const okSums = verifyArtifactAgainstManifest(artifactPath, sumsPath);
    assert.equal(okSums.ok, true);
    assert.equal(okSums.actualSha256, digest);

    // Valid JSON manifest
    const jsonManifest = path.join(dir, 'manifest.json');
    fs.writeFileSync(
      jsonManifest,
      JSON.stringify({ files: [{ path: 'godx-release.tar.gz', sha256: digest }] }),
      'utf8'
    );
    const okJson = verifyArtifactAgainstManifest(artifactPath, jsonManifest);
    assert.equal(okJson.ok, true);

    // Parse helper check
    const parsed = parseChecksumManifest(`${digest}  *godx-release.tar.gz\n`);
    assert.equal(parsed['godx-release.tar.gz'], digest);

    // Tampered file fails closed
    fs.writeFileSync(artifactPath, `${payload}-TAMPERED`, 'utf8');
    const tampered = verifyArtifactAgainstManifest(artifactPath, sumsPath);
    assert.equal(tampered.ok, false);
    assert.match(tampered.error || '', /SHA-256 verification FAILED/i);

    // Missing manifest entry fails closed
    const missingEntry = verifyArtifactAgainstManifest(artifactPath, sumsPath, 'other.tar.gz');
    assert.equal(missingEntry.ok, false);
    assert.match(missingEntry.error || '', /No valid SHA-256 checksum found/i);

    // Path traversal manifest key rejected immediately
    const traversal = verifyArtifactAgainstManifest(artifactPath, sumsPath, '../../etc/passwd');
    assert.equal(traversal.ok, false);
    assert.match(traversal.error || '', /Unsafe artifact manifest key/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8 & 9. Environment Config Security, 0600 Permissions & Existing Preservation
// ---------------------------------------------------------------------------
test('Universal Installer: blocks public bind 0.0.0.0, enforces 0600 .env, and preserves existing secrets', () => {
  const ws = createFakeWorkspace();
  try {
    // Rejects insecure public bind 0.0.0.0
    const blocked = ensureSecureLocalEnv({
      projectRoot: ws,
      mode: 'server',
      host: '0.0.0.0',
      port: 3000,
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.issues[0], /0\.0\.0\.0/);

    // Rejects invalid port
    const badPort = ensureSecureLocalEnv({
      projectRoot: ws,
      mode: 'laptop',
      host: '127.0.0.1',
      port: 99999,
    });
    assert.equal(badPort.ok, false);

    // Creates fresh secure .env with 0600 permissions on POSIX
    const created = ensureSecureLocalEnv({
      projectRoot: ws,
      mode: 'laptop',
      host: '127.0.0.1',
      port: 3000,
    });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);
    assert.equal(created.permissionsRestricted, true);
    if (process.platform !== 'win32') {
      const modeBits = fs.statSync(created.envPath).mode & 0o777;
      assert.equal(modeBits, 0o600);
    }
    const content1 = fs.readFileSync(created.envPath, 'utf8');
    assert.match(content1, /HOST="127\.0\.0\.1"/);
    assert.match(content1, /GOD_ARTEX_ENABLED="false"/);

    // Preserves existing custom secrets on re-install
    fs.writeFileSync(
      created.envPath,
      'GEMINI_API_KEY="AIzaSyFakeSecretValueForTesting12345"\nCUSTOM_USER_FLAG="keep-me"\n',
      { encoding: 'utf8', mode: 0o600 }
    );
    const preserved = ensureSecureLocalEnv({
      projectRoot: ws,
      mode: 'laptop',
      host: '127.0.0.1',
      port: 3000,
    });
    assert.equal(preserved.ok, true);
    assert.equal(preserved.preservedExisting, true);
    const content2 = fs.readFileSync(created.envPath, 'utf8');
    assert.match(content2, /CUSTOM_USER_FLAG="keep-me"/);
    assert.match(content2, /AIzaSyFakeSecretValueForTesting12345/);
    assert.match(content2, /HOST="127\.0\.0\.1"/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Safe Update & Automatic / Manual Rollback
// ---------------------------------------------------------------------------
test('Universal Installer: verifies update checksums, backs up, auto-rolls back on failure, and blocks .env overwrites', async () => {
  const ws = createFakeWorkspace({ existingEnv: 'GEMINI_API_KEY="secret-stay-intact"\n' });
  const srcDir = createTempDir('godx-upd-src-');
  const runtimeDir = createTempDir('godx-rt-upd-');
  try {
    fs.writeFileSync(path.join(ws, 'app-note.txt'), 'version-1\n', 'utf8');

    const newNote = 'version-2\n';
    const addedFile = 'new-feature.txt';
    const addedBody = 'hello-v2\n';
    fs.writeFileSync(path.join(srcDir, 'app-note.txt'), newNote, 'utf8');
    fs.writeFileSync(path.join(srcDir, addedFile), addedBody, 'utf8');

    const manifestPath = path.join(srcDir, 'manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        files: [
          { path: 'app-note.txt', sha256: sha256Text(newNote) },
          { path: addedFile, sha256: sha256Text(addedBody) },
        ],
      }),
      'utf8'
    );

    // 10a. Rejects manifest attempting to overwrite .env
    const evilManifest = path.join(srcDir, 'evil.json');
    fs.writeFileSync(path.join(srcDir, '.env'), 'HOST="0.0.0.0"\n', 'utf8');
    fs.writeFileSync(
      evilManifest,
      JSON.stringify({ files: [{ path: '.env', sha256: sha256Text('HOST="0.0.0.0"\n') }] }),
      'utf8'
    );
    const blockedEnvUpdate = await runSafeUpdate({
      projectRoot: ws,
      sourceDir: srcDir,
      manifestPath: evilManifest,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
    });
    assert.equal(blockedEnvUpdate.ok, false);
    assert.match(blockedEnvUpdate.error || '', /protected update path "\.env"/i);

    // 10b. Auto-rollback when post-update verification fails
    const failedVerify = await runSafeUpdate({
      projectRoot: ws,
      sourceDir: srcDir,
      manifestPath,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      verifyAfterUpdateFn: async () => false,
    });
    assert.equal(failedVerify.ok, false);
    assert.equal(failedVerify.rolledBack, true);
    assert.equal(fs.readFileSync(path.join(ws, 'app-note.txt'), 'utf8'), 'version-1\n');
    assert.equal(fs.existsSync(path.join(ws, addedFile)), false);

    // 10c. Successful verified update + manual rollback
    const okUpdate = await runSafeUpdate({
      projectRoot: ws,
      sourceDir: srcDir,
      manifestPath,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      verifyAfterUpdateFn: async () => true,
    });
    assert.equal(okUpdate.ok, true);
    assert.ok(okUpdate.backupId);
    assert.equal(fs.readFileSync(path.join(ws, 'app-note.txt'), 'utf8'), 'version-2\n');
    assert.equal(fs.existsSync(path.join(ws, addedFile)), true);

    const manualRb = rollbackSafeUpdate({
      backupId: okUpdate.backupId!,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
    });
    assert.equal(manualRb.ok, true);
    assert.equal(fs.readFileSync(path.join(ws, 'app-note.txt'), 'utf8'), 'version-1\n');
    assert.equal(fs.existsSync(path.join(ws, addedFile)), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 11. Uninstall Safeguards (Confirmation & User Data Preservation)
// ---------------------------------------------------------------------------
test('Universal Installer: uninstall requires confirmation and preserves .env/backups/logs by default', async () => {
  const ws = createFakeWorkspace({ existingEnv: 'GEMINI_API_KEY="keep-my-key"\n' });
  const runtimeDir = createTempDir('godx-rt-uninst-');
  try {
    fs.mkdirSync(path.join(ws, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'dist', 'index.html'), '<html></html>', 'utf8');
    fs.mkdirSync(path.join(runtimeDir, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(runtimeDir, 'godx-server.log'), 'log line\n', 'utf8');
    fs.writeFileSync(path.join(runtimeDir, 'server-state.json'), '{"pid":999999}\n', 'utf8');

    const plan = planSafeUninstall({
      projectRoot: ws,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
    });
    assert.ok(plan.willRemove.some((p) => p.endsWith('dist')));
    assert.ok(plan.willPreserveUserData.some((p) => p.endsWith('.env')));
    assert.ok(plan.willPreserveUserData.some((p) => p.endsWith('backups')));

    // Refuses without explicit confirmation
    const unconfirmed = await runSafeUninstall({
      projectRoot: ws,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      confirmed: false,
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.requiresConfirmation, true);
    assert.equal(fs.existsSync(path.join(ws, 'dist')), true);

    // Confirmed ordinary uninstall removes build/state but keeps user data
    const confirmed = await runSafeUninstall({
      projectRoot: ws,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      confirmed: true,
    });
    assert.equal(confirmed.ok, true);
    assert.equal(fs.existsSync(path.join(ws, 'dist')), false);
    assert.equal(fs.existsSync(path.join(ws, '.env')), true);
    assert.equal(fs.existsSync(path.join(runtimeDir, 'backups')), true);
    assert.equal(fs.existsSync(path.join(runtimeDir, 'godx-server.log')), true);

    // Explicit purgeUserData removes user data when confirmed
    const purged = await runSafeUninstall({
      projectRoot: ws,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      confirmed: true,
      purgeUserData: true,
    });
    assert.equal(purged.ok, true);
    assert.equal(fs.existsSync(path.join(ws, '.env')), false);
    assert.equal(fs.existsSync(path.join(runtimeDir, 'backups')), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 12 & 13. Port Conflict Detection + Server Startup & Health Verification
// ---------------------------------------------------------------------------
test('Universal Installer: detects live port conflicts at [7/8] and verifies health at [8/8]', async () => {
  const ws = createFakeWorkspace();
  const runtimeDir = createTempDir('godx-rt-port-');
  const sockets = new Set<net.Socket>();
  const blocker = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    // Respond with non-GOD-X HTTP 404 so health probe exits immediately
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  try {
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const occupiedPort = (blocker.address() as net.AddressInfo).port;

    // 12. Real TCP port conflict fails safely at [7/8]
    const outPort = createMemoryWriter();
    const conflictRes = await runUniversalInstall({
      projectRoot: ws,
      mode: 'laptop',
      host: '127.0.0.1',
      port: occupiedPort,
      noStart: true,
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      pythonVersionOverride: null,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: outPort.writer,
    });
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.stepsCompleted, 6);
    assert.match(conflictRes.failure?.whatFailed || '', /already occupied/i);

    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));

    // 13a. Post-install health verification fails closed when startServerFn reports error
    const outFailHealth = createMemoryWriter();
    const failHealth = await runUniversalInstall({
      projectRoot: ws,
      mode: 'laptop',
      host: '127.0.0.1',
      port: occupiedPort,
      noStart: false,
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      pythonVersionOverride: null,
      startServerFn: async () => ({
        ok: false,
        url: `http://127.0.0.1:${occupiedPort}`,
        error: 'Simulated health check timeout with GEMINI_API_KEY=AIzaSySecret1234567890abcdef',
      }),
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: outFailHealth.writer,
    });
    assert.equal(failHealth.ok, false);
    assert.equal(failHealth.stepsCompleted, 7);

    // 14. Secret redaction in diagnostic log verified!
    const logContents = fs.readFileSync(failHealth.logFile, 'utf8');
    assert.doesNotMatch(logContents, /AIzaSySecret1234567890abcdef/);
    assert.match(logContents, /\[REDACTED\]/);

    // 13b. Post-install health verification passes cleanly
    const outOkHealth = createMemoryWriter();
    const okHealth = await runUniversalInstall({
      projectRoot: ws,
      mode: 'laptop',
      host: '127.0.0.1',
      port: occupiedPort,
      noStart: false,
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      pythonVersionOverride: null,
      startServerFn: async () => ({
        ok: true,
        url: `http://127.0.0.1:${occupiedPort}`,
      }),
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: outOkHealth.writer,
    });
    assert.equal(okHealth.ok, true);
    assert.equal(okHealth.stepsCompleted, 8);
    assert.match(outOkHealth.text(), /\[8\/8\] Verifying health/);
  } finally {
    try {
      blocker.close();
    } catch {
      // already closed
    }
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 15. Privilege Boundaries, Service Templates, CLI Repair & Bootstrap Scripts
// ---------------------------------------------------------------------------
test('Universal Installer: enforces privilege boundaries, systemd/launchd templates, CLI repair, and valid bootstrap scripts', async () => {
  const ws = createFakeWorkspace();
  const runtimeDir = createTempDir('godx-rt-priv-');
  const serviceDir = createTempDir('godx-svc-');
  try {
    const unitTarget = path.join(serviceDir, 'god-x.service');

    // Blocked without --approve-privileged
    const outBlocked = createMemoryWriter();
    const blocked = await runUniversalInstall({
      projectRoot: ws,
      mode: 'server',
      installService: true,
      approvePrivileged: false,
      serviceTargetPath: unitTarget,
      noStart: true,
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      pythonVersionOverride: null,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: outBlocked.writer,
    });
    assert.equal(blocked.ok, false);
    assert.equal(fs.existsSync(unitTarget), false);
    assert.match(blocked.failure?.whatFailed || '', /explicit administrator approval/i);

    // Allowed when explicitly approved
    const outApproved = createMemoryWriter();
    const approved = await runUniversalInstall({
      projectRoot: ws,
      mode: 'server',
      installService: true,
      approvePrivileged: true,
      serviceTargetPath: unitTarget,
      noStart: true,
      nodeVersionOverride: 'v22.14.0',
      npmVersionOverride: '10.9.0',
      pythonVersionOverride: null,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: outApproved.writer,
    });
    assert.equal(approved.ok, true);
    assert.equal(approved.serviceFileWritten, unitTarget);
    const unitBody = fs.readFileSync(unitTarget, 'utf8');
    assert.match(unitBody, /Environment=HOST=127\.0\.0\.1/);
    assert.match(unitBody, /NoNewPrivileges=true/);
    assert.match(unitBody, /ProtectSystem=strict/);

    // Template generators sanity check
    const systemdSample = generateSystemdServiceUnit({ projectRoot: ws, user: 'godx' });
    assert.match(systemdSample, /User=godx/);
    const launchdSample = generateLaunchdPlist({
      projectRoot: ws,
      logFile: path.join(runtimeDir, 'godx-server.log'),
    });
    assert.match(launchdSample, /<string>127\.0\.0\.1<\/string>/);

    // CLI repair integrates cleanly with Phase 2 RemediationExecutor
    const repairDiag = await runCliRepair({
      projectRoot: ws,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      apply: false,
    });
    assert.equal(repairDiag.ok, true);
    assert.equal(repairDiag.mode, 'diagnose');

    // Version summary reports honest range & lockfile strategy
    const verSummary = resolveInstalledVersionSummary(process.cwd());
    assert.match(verSummary.supportedNodeRange, />=22\.13\.0 <25\.0\.0/);
    assert.match(verSummary.lockfileStrategy, /bun\.lock/);

    // CLI wiring smoke checks (`version`, `uninstall` dry-run, `help`)
    const verOut = createMemoryWriter();
    const verCode = await executeCli(['version'], {
      projectRoot: process.cwd(),
      writer: verOut.writer,
    });
    assert.equal(verCode, 0);
    assert.match(verOut.text(), />=22\.13\.0 <25\.0\.0/);

    const uninstOut = createMemoryWriter();
    const uninstCode = await executeCli(['uninstall'], {
      projectRoot: ws,
      env: { ...process.env, GOD_RUNTIME_DIR: runtimeDir },
      writer: uninstOut.writer,
    });
    assert.equal(uninstCode, 1);
    assert.match(uninstOut.text(), /--confirm-uninstall/);

    // Bootstrap scripts validation: install.sh passes bash -n, install.ps1 has SHA-256 + icacls
    const repoRoot = process.cwd();
    const shPath = path.join(repoRoot, 'install.sh');
    const ps1Path = path.join(repoRoot, 'install.ps1');
    assert.equal(fs.existsSync(shPath), true);
    assert.equal(fs.existsSync(ps1Path), true);
    execFileSync('bash', ['-n', shPath], { stdio: 'pipe' });

    const ps1Text = fs.readFileSync(ps1Path, 'utf8');
    assert.match(ps1Text, /Get-FileHash -LiteralPath \$resolvedArchive -Algorithm SHA256/);
    assert.match(ps1Text, /icacls\.exe/);
    assert.match(ps1Text, /ApprovePrivileged/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(serviceDir, { recursive: true, force: true });
  }
});
