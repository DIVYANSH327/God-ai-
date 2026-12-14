import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const targets = ['dist', 'server.js'];

for (const relativeTarget of targets) {
  const absoluteTarget = path.join(projectRoot, relativeTarget);
  if (fs.existsSync(absoluteTarget)) {
    fs.rmSync(absoluteTarget, { recursive: true, force: true });
    console.log(`[clean] Removed ${relativeTarget}`);
  }
}
