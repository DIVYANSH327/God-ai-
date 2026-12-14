import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const sentinelDir = path.join(projectRoot, 'sentinel-agent');
const testTarget = path.join('sentinel-agent', 'test_sentinel_agent.py');

function findPython3Command() {
  const candidates =
    process.platform === 'win32'
      ? [
          { command: 'py', prefixArgs: ['-3'] },
          { command: 'python', prefixArgs: [] },
          { command: 'python3', prefixArgs: [] },
        ]
      : [
          { command: 'python3', prefixArgs: [] },
          { command: 'python', prefixArgs: [] },
        ];

  for (const candidate of candidates) {
    const probe = spawnSync(candidate.command, [...candidate.prefixArgs, '--version'], {
      cwd: projectRoot,
      encoding: 'utf8',
    });
    if (probe.error || probe.status !== 0) {
      continue;
    }
    const versionText = `${probe.stdout || ''} ${probe.stderr || ''}`;
    if (/Python\s+3\./i.test(versionText)) {
      return candidate;
    }
  }
  return null;
}

const python = findPython3Command();
if (!python) {
  console.error(
    '[test:python] Python 3 interpreter not found. Install Python 3 (on Windows, ensure `py -3` or `python` is in PATH).'
  );
  process.exit(1);
}

const existingPythonPath = process.env.PYTHONPATH?.trim();
const mergedPythonPath = existingPythonPath
  ? `${sentinelDir}${path.delimiter}${existingPythonPath}`
  : sentinelDir;

const result = spawnSync(
  python.command,
  [...python.prefixArgs, '-m', 'unittest', testTarget, '-v'],
  {
    cwd: projectRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      PYTHONPATH: mergedPythonPath,
    },
  }
);

if (result.error) {
  console.error(`[test:python] Failed to run Python tests: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
