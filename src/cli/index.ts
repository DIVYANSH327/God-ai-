import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeCli } from './commands.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..', '..');

executeCli(process.argv.slice(2), { projectRoot })
  .then((exitCode) => {
    process.exit(exitCode);
  })
  .catch((err) => {
    console.error(
      '[GOD-X CLI ERROR]',
      err instanceof Error ? err.message : String(err)
    );
    process.exit(1);
  });
