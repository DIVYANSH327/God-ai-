import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BackupFileEntry, InstallationBackupRecord } from './installerTypes.ts';

function sha256Text(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

export class InstallationRollback {
  private readonly backups = new Map<string, InstallationBackupRecord>();

  public createBackupRecord(jobId: string, targetId: string): InstallationBackupRecord {
    const record: InstallationBackupRecord = {
      backupId: `instbak-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      jobId,
      targetId,
      createdAtIso: new Date().toISOString(),
      files: [],
      createdDirectories: [],
    };
    this.backups.set(record.backupId, record);
    return record;
  }

  public snapshotFileBeforeWrite(backupId: string, filePath: string): BackupFileEntry {
    const record = this.backups.get(backupId);
    if (!record) {
      throw new Error(`Unknown backupId: ${backupId}`);
    }
    const resolved = path.resolve(filePath);
    const existing = record.files.find((f) => f.filePath === resolved);
    if (existing) return existing;

    const existedBefore = fs.existsSync(resolved);
    const originalContent = existedBefore ? fs.readFileSync(resolved, 'utf8') : undefined;
    const entry: BackupFileEntry = {
      filePath: resolved,
      existedBefore,
      originalContent,
      originalSha256: originalContent !== undefined ? sha256Text(originalContent) : undefined,
    };
    record.files.push(entry);
    return entry;
  }

  public markFileWritten(backupId: string, filePath: string): void {
    const record = this.backups.get(backupId);
    if (!record) return;
    const resolved = path.resolve(filePath);
    const entry = record.files.find((f) => f.filePath === resolved);
    if (entry && fs.existsSync(resolved)) {
      entry.writtenSha256 = sha256Text(fs.readFileSync(resolved, 'utf8'));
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

  public getBackup(backupId: string): InstallationBackupRecord | null {
    return this.backups.get(backupId) ?? null;
  }

  /**
   * Restores ONLY files/directories changed by this specific installation job.
   * Refuses to clobber files that were modified externally by the user after the job ran.
   */
  public rollback(backupId: string): {
    ok: boolean;
    restoredFiles: string[];
    removedDirectories: string[];
    skippedModifiedFiles: string[];
    error?: string;
  } {
    const record = this.backups.get(backupId);
    if (!record) {
      return {
        ok: false,
        restoredFiles: [],
        removedDirectories: [],
        skippedModifiedFiles: [],
        error: `Backup record ${backupId} not found.`,
      };
    }

    const restoredFiles: string[] = [];
    const skippedModifiedFiles: string[] = [];
    const removedDirectories: string[] = [];

    for (const file of [...record.files].reverse()) {
      if (fs.existsSync(file.filePath) && file.writtenSha256) {
        const currentSha = sha256Text(fs.readFileSync(file.filePath, 'utf8'));
        if (currentSha !== file.writtenSha256) {
          skippedModifiedFiles.push(file.filePath);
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

    // Only remove empty directories that were created by this job
    for (const dir of [...record.createdDirectories].reverse()) {
      try {
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
          removedDirectories.push(dir);
        }
      } catch {
        // Leave non-empty directories intact to avoid deleting user data
      }
    }

    return {
      ok: true,
      restoredFiles,
      removedDirectories,
      skippedModifiedFiles,
    };
  }
}
