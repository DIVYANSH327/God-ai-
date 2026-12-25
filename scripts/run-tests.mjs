import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const srcRoot = path.join(projectRoot, 'src');

function collectTestFiles(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(fullPath, results);
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      results.push(path.relative(projectRoot, fullPath));
    }
  }
  return results;
}

const extraArgs = process.argv.slice(2);
const testFiles =
  extraArgs.length > 0
    ? extraArgs
    : collectTestFiles(srcRoot).sort((a, b) => a.localeCompare(b));

if (testFiles.length === 0) {
  console.error('[test] No *.test.ts files found under src/.');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=2', ...testFiles], {
  cwd: projectRoot,
  stdio: 'inherit',
  env: process.env,
});

if (result.error) {
  console.error(`[test] Failed to execute tsx test runner: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
