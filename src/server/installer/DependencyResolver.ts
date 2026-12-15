import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DependencyCheckSpec,
  DependencyResolutionReport,
  PackageArtifactChecksum,
} from './installerTypes.ts';

const REQUIRED_GODX_PACKAGES = [
  'express',
  'vite',
  'react',
  'tsx',
  '@google/genai',
  'dotenv',
];

const UNVERIFIED_REMOTE_SCRIPT_PATTERNS: ReadonlyArray<RegExp> = [
  /curl\s+[^|\n]*\|\s*(?:ba)?sh/i,
  /wget\s+[^|\n]*\|\s*(?:ba)?sh/i,
  /invoke-restmethod[^|\n]*\|\s*iex/i,
  /\birm\s+[^|\n]*\|\s*iex\b/i,
  /iwr\s+[^|\n]*\|\s*iex/i,
];

export function containsUnverifiedRemoteScript(input: string): boolean {
  return UNVERIFIED_REMOTE_SCRIPT_PATTERNS.some((pattern) => pattern.test(input));
}

export function computeFileSha256(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export class DependencyResolver {
  public resolve(
    installPath: string,
    options?: {
      requiredPackages?: string[];
      artifacts?: PackageArtifactChecksum[];
      proposedScripts?: string[];
    }
  ): DependencyResolutionReport {
    const requiredPackages = options?.requiredPackages ?? REQUIRED_GODX_PACKAGES;
    const lockPath = path.join(installPath, 'package-lock.json');
    const lockfilePresent = fs.existsSync(lockPath);
    let lockedMap: Record<string, { version?: string }> = {};

    if (lockfilePresent) {
      try {
        const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
          packages?: Record<string, { version?: string }>;
        };
        lockedMap = parsed.packages || {};
      } catch {
        lockedMap = {};
      }
    }

    const dependencies: DependencyCheckSpec[] = [];
    const missingPackages: string[] = [];

    for (const pkgName of requiredPackages) {
      const pkgJsonPath = path.join(installPath, 'node_modules', ...pkgName.split('/'), 'package.json');
      const installed = fs.existsSync(pkgJsonPath);
      let installedVersion: string | null = null;
      if (installed) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { version?: string };
          installedVersion = pkg.version || 'installed';
        } catch {
          installedVersion = 'installed';
        }
      } else {
        missingPackages.push(pkgName);
      }

      const lockedEntry = lockedMap[`node_modules/${pkgName}`];
      dependencies.push({
        packageName: pkgName,
        required: true,
        installed,
        installedVersion,
        lockedVersion: lockedEntry?.version ?? null,
      });
    }

    const checksumErrors: string[] = [];
    for (const artifact of options?.artifacts ?? []) {
      if (!fs.existsSync(artifact.filePath)) {
        checksumErrors.push(`Artifact missing for checksum verification: ${artifact.filePath}`);
        continue;
      }
      const actual = computeFileSha256(artifact.filePath);
      if (actual.toLowerCase() !== artifact.expectedSha256.trim().toLowerCase()) {
        checksumErrors.push(
          `SHA-256 mismatch for ${path.basename(artifact.filePath)}: expected ${artifact.expectedSha256}, got ${actual}`
        );
      }
    }

    const rejectedScripts: string[] = [];
    for (const script of options?.proposedScripts ?? []) {
      if (containsUnverifiedRemoteScript(script)) {
        rejectedScripts.push(script);
      }
    }

    return {
      installPath,
      lockfilePresent,
      lockfileType: lockfilePresent ? 'package-lock.json' : 'none',
      dependencies,
      missingPackages,
      checksumVerified: checksumErrors.length === 0,
      checksumErrors,
      rejectedScripts,
    };
  }
}
