#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function resolveTsxLoaderUrl() {
  const loaderPath = path.join(projectRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs');
  return fs.existsSync(loaderPath) ? pathToFileURL(loaderPath).href : null;
}

function resolveTsxCliPath() {
  const pkgPath = path.join(projectRoot, 'node_modules', 'tsx', 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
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

const args = process.argv.slice(2);
const tsxLoaderUrl = resolveTsxLoaderUrl();
const tsxCli = resolveTsxCliPath();

// Bootstrap fallback: allow `godx install` to work cleanly even before node_modules exists
if (!tsxLoaderUrl && !tsxCli) {
  if (args[0]?.toLowerCase() === 'install') {
    let cmd = 'npm';
    let cmdArgs = ['install'];
    if (process.platform === 'win32') {
      const bundledNpmCli = path.join(
        path.dirname(process.execPath),
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js'
      );
      if (fs.existsSync(bundledNpmCli)) {
        cmd = process.execPath;
        cmdArgs = [bundledNpmCli, 'install'];
      } else {
        cmd = process.env.ComSpec || 'cmd.exe';
        cmdArgs = ['/d', '/c', 'npm.cmd', 'install'];
      }
    }
    const res = spawnSync(cmd, cmdArgs, {
      cwd: projectRoot,
      stdio: 'inherit',
      shell: false,
    });
    process.exit(res.status ?? 1);
  }
  console.error(
    '[GOD-X CLI] Local dependencies are not installed yet. Run `godx install` or `npm install` first.'
  );
  process.exit(1);
}

const cliEntry = path.join(projectRoot, 'src', 'cli', 'index.ts');
const spawnArgs = tsxLoaderUrl
  ? ['--import', tsxLoaderUrl, cliEntry, ...args]
  : [tsxCli, cliEntry, ...args];

const child = spawn(process.execPath, spawnArgs, {
  cwd: projectRoot,
  env: process.env,
  stdio: 'inherit',
  shell: false,
});

const forwardSignal = (sig) => {
  // On Windows, Ctrl+C is delivered to the console process group automatically.
  // On POSIX, explicitly forward SIGINT/SIGTERM to the child so it shuts down cleanly.
  if (process.platform !== 'win32' && !child.killed) {
    try {
      child.kill(sig);
    } catch {
      // Ignore if child already exited
    }
  }
};

process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));

child.once('error', (err) => {
  console.error(`[GOD-X CLI] Failed to launch CLI runtime: ${err.message}`);
  process.exit(1);
});

child.once('exit', (code, signal) => {
  if (signal && code === null) {
    process.exit(1);
  }
  process.exit(code ?? 0);
});
