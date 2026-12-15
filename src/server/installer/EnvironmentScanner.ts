import fs from 'node:fs';
import path from 'node:path';
import { evaluateRuntimeCompatibility } from '../../cli/checks.ts';
import type { ServerAdapter, ServerTarget } from '../serverAdapters/adapterTypes.ts';
import type { EnvironmentScanResult } from './installerTypes.ts';

const MIN_DISK_BYTES = 250 * 1024 * 1024; // 250 MB
const MIN_MEM_BYTES = 256 * 1024 * 1024; // 256 MB

export class EnvironmentScanner {
  public async scan(
    target: ServerTarget,
    adapter: ServerAdapter
  ): Promise<EnvironmentScanResult> {
    if (!target.authorized) {
      throw new Error(`Target "${target.id}" is not authorized for environment scanning.`);
    }

    const capabilities = await adapter.detect(target);
    const warnings: string[] = [...(capabilities.runtimeWarnings || [])];

    const diskSufficient =
      capabilities.availableDiskBytes === undefined
        ? true
        : capabilities.availableDiskBytes >= MIN_DISK_BYTES;
    if (!diskSufficient) {
      warnings.push('Available disk space is below the 250 MB minimum recommendation.');
    }

    const memorySufficient =
      capabilities.availableMemoryBytes === undefined
        ? true
        : capabilities.availableMemoryBytes >= MIN_MEM_BYTES;
    if (!memorySufficient) {
      warnings.push('Available free memory is below 256 MB.');
    }

    let writePermissionOk = true;
    if (target.connectionType === 'local' && target.allowedPaths[0]) {
      const checkDir = path.resolve(target.allowedPaths[0]);
      try {
        const probeDir = fs.existsSync(checkDir) ? checkDir : path.dirname(checkDir);
        fs.accessSync(probeDir, fs.constants.W_OK);
      } catch {
        writePermissionOk = false;
        warnings.push(`Write permission check failed for ${checkDir}.`);
      }
    }

    const nodeVer = capabilities.runtimeVersions.node || '';
    const projectRoot = target.allowedPaths[0] || process.cwd();
    let runtimeCompatible = capabilities.supported !== false;
    if (target.connectionType === 'local') {
      const compat = evaluateRuntimeCompatibility(projectRoot, {
        nodeVersion: nodeVer || '0.0.0',
        pythonVersion: capabilities.runtimeVersions.python ?? null,
      });
      runtimeCompatible = compat.nodeStatus === 'supported';
      if (!runtimeCompatible) {
        if (!warnings.some((w) => w.includes(compat.nodeMessage))) {
          warnings.push(compat.nodeMessage);
        }
      }
    }

    return {
      targetId: target.id,
      scannedAtIso: new Date().toISOString(),
      capabilities,
      diskSufficient,
      memorySufficient,
      writePermissionOk,
      runtimeCompatible,
      warnings,
    };
  }
}
