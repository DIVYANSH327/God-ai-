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

function resolveTsxCliPath() {
  const tsxPkgPath = path.join(projectRoot, 'node_modules', 'tsx', 'package.json');
  if (!fs.existsSync(tsxPkgPath)) {
    return null;
  }
  const pkg = JSON.parse(fs.readFileSync(tsxPkgPath, 'utf8'));
  const binRelative =
    typeof pkg.bin === 'string'
      ? pkg.bin
      : pkg.bin && typeof pkg.bin.tsx === 'string'
        ? pkg.bin.tsx
        : null;
  if (!binRelative) return null;
  const resolved = path.resolve(path.dirname(tsxPkgPath), binRelative);
  return fs.existsSync(resolved) ? resolved : null;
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

const tsxCli = resolveTsxCliPath();
if (!tsxCli) {
  console.error(
    '[test] Local tsx dependency not found in node_modules. Run `npm install` before running tests.'
  );
  process.exit(1);
}

const result = spawnSync(process.execPath, [tsxCli, '--test', ...testFiles], {
  cwd: projectRoot,
  stdio: 'inherit',
  env: process.env,
});

if (result.error) {
  console.error(`[test] Failed to execute tsx test runner: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
