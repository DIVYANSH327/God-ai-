import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

interface RepairFileSnapshot {
  filePath: string;
  existedBefore: boolean;
  originalContent?: string;
  writtenSha256?: string;
}

export interface RepairBackupRecord {
  backupId: string;
  jobId: string;
  targetId: string;
  createdAtIso: string;
  files: RepairFileSnapshot[];
  createdDirectories: string[];
}

function hashText(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Transactional per-job backup and rollback manager for the Repair Engine.
 * Restores ONLY files and empty directories modified by that specific repair job,
 * refusing to overwrite unrelated subsequent user edits.
 */
export class RepairRollback {
  private readonly backups = new Map<string, RepairBackupRecord>();

  public beginTransaction(jobId: string, targetId: string): RepairBackupRecord {
    const record: RepairBackupRecord = {
      backupId: `repbak-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      jobId,
      targetId,
      createdAtIso: new Date().toISOString(),
      files: [],
      createdDirectories: [],
    };
    this.backups.set(record.backupId, record);
    return record;
  }

  public snapshotFile(backupId: string, filePath: string): void {
    const record = this.backups.get(backupId);
    if (!record) return;
    const resolved = path.resolve(filePath);
    if (record.files.some((f) => f.filePath === resolved)) return;
    const existedBefore = fs.existsSync(resolved);
    record.files.push({
      filePath: resolved,
      existedBefore,
      originalContent: existedBefore ? fs.readFileSync(resolved, 'utf8') : undefined,
    });
  }

  public recordWrittenFile(backupId: string, filePath: string): void {
    const record = this.backups.get(backupId);
    if (!record) return;
    const resolved = path.resolve(filePath);
    const entry = record.files.find((f) => f.filePath === resolved);
    if (entry && fs.existsSync(resolved)) {
      entry.writtenSha256 = hashText(fs.readFileSync(resolved, 'utf8'));
    }
  }

  public recordCreatedDirectory(backupId: string, dirPath: string): void {
    const record = this.backups.get(backupId);
    if (!record) return;
    const resolved = path.resolve(dirPath);
    if (!record.createdDirectories.includes(resolved)) {
      record.createdDirectories.push(resolved);
    }
  }

  public rollback(backupId: string): {
    ok: boolean;
    restoredFiles: string[];
    removedDirectories: string[];
    skippedUserModifiedFiles: string[];
    error?: string;
  } {
    const record = this.backups.get(backupId);
    if (!record) {
      return {
        ok: false,
        restoredFiles: [],
        removedDirectories: [],
        skippedUserModifiedFiles: [],
        error: `Repair backup "${backupId}" not found.`,
      };
    }

    const restoredFiles: string[] = [];
    const skippedUserModifiedFiles: string[] = [];
    const removedDirectories: string[] = [];

    for (const file of [...record.files].reverse()) {
      if (fs.existsSync(file.filePath) && file.writtenSha256) {
        const currentSha = hashText(fs.readFileSync(file.filePath, 'utf8'));
        if (currentSha !== file.writtenSha256) {
          skippedUserModifiedFiles.push(file.filePath);
          continue;
        }
      }

      if (file.existedBefore && file.originalContent !== undefined) {
        fs.mkdirSync(path.dirname(file.filePath), { recursive: true });
        fs.writeFileSync(file.filePath, file.originalContent, 'utf8');
        restoredFiles.push(file.filePath);
      } else if (!file.existedBefore && fs.existsSync(file.filePath)) {
        fs.rmSync(file.filePath, { force: true });
        restoredFiles.push(file.filePath);
      }
    }

    for (const dir of [...record.createdDirectories].reverse()) {
      try {
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
          removedDirectories.push(dir);
        }
      } catch {
        // Never remove non-empty directories
      }
    }

    return {
      ok: true,
      restoredFiles,
      removedDirectories,
      skippedUserModifiedFiles,
    };
  }
}
