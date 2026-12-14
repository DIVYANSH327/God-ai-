import crypto from 'node:crypto';
import { and, count, desc, eq } from 'drizzle-orm';
import { db } from './index.ts';
import { kaggleAuditEvents, kaggleStagedRuns } from './schema.ts';
import type { KaggleExperimentRun } from '../shared/kaggleValidation.ts';

export interface KaggleAuditRecord {
  id: string;
  timestamp: string;
  tenantScope: string;
  event: string;
  runId?: string;
  statusCode: number;
  callerIp: string;
  detail: string;
}

export interface StageKaggleRunInput {
  record: KaggleExperimentRun;
  callerIp: string;
  tenantScope?: string;
}

export interface StageKaggleRunResult {
  inserted: boolean;
  duplicate: boolean;
  record: KaggleExperimentRun;
}

export interface AcknowledgeKaggleRunInput {
  runId: string;
  acknowledgedBy: string;
  tenantScope?: string;
}

export interface KagglePersistenceStore {
  stageRunAtomic(input: StageKaggleRunInput): Promise<StageKaggleRunResult>;
  listStagedRuns(tenantScope?: string, limit?: number): Promise<KaggleExperimentRun[]>;
  countStagedRuns(tenantScope?: string): Promise<number>;
  acknowledgeStagedRun(input: AcknowledgeKaggleRunInput): Promise<boolean>;
  recordAudit(entry: Omit<KaggleAuditRecord, 'id' | 'timestamp' | 'tenantScope'> & { tenantScope?: string }): Promise<void>;
  listAuditTrail(tenantScope?: string, limit?: number): Promise<KaggleAuditRecord[]>;
}

function normalizeTenantScope(scope?: string): string {
  const cleaned = (scope || '').trim().slice(0, 96);
  return cleaned || 'global';
}

function safeParseRun(row: typeof kaggleStagedRuns.$inferSelect): KaggleExperimentRun {
  try {
    const parsed = JSON.parse(row.payloadJson) as KaggleExperimentRun;
    return {
      ...parsed,
      runId: row.runId,
      ingestedAt: parsed.ingestedAt || row.ingestedAt.toISOString(),
    };
  } catch {
    return {
      runId: row.runId,
      experimentName: row.experimentName,
      notebookSlug: row.notebookSlug,
      modelName: row.modelName,
      framework: row.framework,
      status: row.runStatus as KaggleExperimentRun['status'],
      datasetProvenance: {
        datasetRef: 'unspecified',
        version: 'v1',
        sourceUrl: '',
        checksumSha256: '',
        license: 'unspecified',
      },
      metrics: {},
      resultSummary: '',
      runTimestamp: row.ingestedAt.toISOString(),
      ownerUid: '',
      tenantId: row.tenantScope,
      ingestedAt: row.ingestedAt.toISOString(),
      sourceChannel: 'kaggle_webhook_staged',
    };
  }
}

function mapAuditRow(row: typeof kaggleAuditEvents.$inferSelect): KaggleAuditRecord {
  return {
    id: row.id,
    timestamp: row.createdAt.toISOString(),
    tenantScope: row.tenantScope,
    event: row.event,
    runId: row.runId || undefined,
    statusCode: row.statusCode,
    callerIp: row.callerIp,
    detail: row.detail,
  };
}

/**
 * Durable PostgreSQL repository for Kaggle webhook staging, atomic deduplication,
 * and audit logging. Never falls back to volatile process-local memory on failure.
 */
export class PostgresKaggleRepository implements KagglePersistenceStore {
  async stageRunAtomic(input: StageKaggleRunInput): Promise<StageKaggleRunResult> {
    const tenantScope = normalizeTenantScope(input.tenantScope);
    const { record, callerIp } = input;
    const now = new Date();

    const insertedRows = await db.transaction(async (tx) => {
      const rows = await tx
        .insert(kaggleStagedRuns)
        .values({
          runId: record.runId,
          tenantScope,
          status: 'staged',
          experimentName: record.experimentName.slice(0, 200),
          notebookSlug: record.notebookSlug.slice(0, 200),
          modelName: record.modelName.slice(0, 160),
          framework: record.framework.slice(0, 80),
          runStatus: record.status,
          payloadJson: JSON.stringify(record),
          callerIp: callerIp.slice(0, 64),
          ingestedAt: now,
        })
        .onConflictDoNothing({ target: kaggleStagedRuns.runId })
        .returning({ runId: kaggleStagedRuns.runId });

      if (rows.length > 0) {
        await tx.insert(kaggleAuditEvents).values({
          id: `kaud-${crypto.randomUUID().slice(0, 12)}`,
          tenantScope,
          event: 'RUN_ACCEPTED_STAGED',
          runId: record.runId,
          statusCode: 202,
          callerIp: callerIp.slice(0, 64),
          detail: `Accepted & verified Kaggle run "${record.runId}" (${record.experimentName}); persisted in PostgreSQL for Firestore sync.`.slice(
            0,
            600
          ),
        });
      } else {
        await tx.insert(kaggleAuditEvents).values({
          id: `kaud-${crypto.randomUUID().slice(0, 12)}`,
          tenantScope,
          event: 'DUPLICATE_RUN_REJECTED',
          runId: record.runId,
          statusCode: 409,
          callerIp: callerIp.slice(0, 64),
          detail: `Rejected duplicate Kaggle runId "${record.runId}" via PostgreSQL unique constraint.`.slice(
            0,
            600
          ),
        });
      }

      return rows;
    });

    if (insertedRows.length === 0) {
      return { inserted: false, duplicate: true, record };
    }

    return { inserted: true, duplicate: false, record };
  }

  async listStagedRuns(tenantScope?: string, limit = 100): Promise<KaggleExperimentRun[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const whereClause = tenantScope
      ? and(
          eq(kaggleStagedRuns.status, 'staged'),
          eq(kaggleStagedRuns.tenantScope, normalizeTenantScope(tenantScope))
        )
      : eq(kaggleStagedRuns.status, 'staged');

    const rows = await db
      .select()
      .from(kaggleStagedRuns)
      .where(whereClause)
      .orderBy(desc(kaggleStagedRuns.ingestedAt))
      .limit(safeLimit);

    return rows.map(safeParseRun);
  }

  async countStagedRuns(tenantScope?: string): Promise<number> {
    const whereClause = tenantScope
      ? and(
          eq(kaggleStagedRuns.status, 'staged'),
          eq(kaggleStagedRuns.tenantScope, normalizeTenantScope(tenantScope))
        )
      : eq(kaggleStagedRuns.status, 'staged');

    const [row] = await db
      .select({ total: count() })
      .from(kaggleStagedRuns)
      .where(whereClause);

    return Number(row?.total ?? 0);
  }

  async acknowledgeStagedRun(input: AcknowledgeKaggleRunInput): Promise<boolean> {
    const runId = input.runId.trim();
    if (!runId) return false;
    const now = new Date();
    const whereClause = input.tenantScope
      ? and(
          eq(kaggleStagedRuns.runId, runId),
          eq(kaggleStagedRuns.status, 'staged'),
          eq(kaggleStagedRuns.tenantScope, normalizeTenantScope(input.tenantScope))
        )
      : and(eq(kaggleStagedRuns.runId, runId), eq(kaggleStagedRuns.status, 'staged'));

    // Transition 'staged' -> 'acknowledged' instead of deleting so run_id remains deduplicated permanently
    const updated = await db
      .update(kaggleStagedRuns)
      .set({
        status: 'acknowledged',
        acknowledgedAt: now,
        acknowledgedBy: input.acknowledgedBy.slice(0, 120),
      })
      .where(whereClause)
      .returning({ runId: kaggleStagedRuns.runId });

    return updated.length > 0;
  }

  async recordAudit(
    entry: Omit<KaggleAuditRecord, 'id' | 'timestamp' | 'tenantScope'> & { tenantScope?: string }
  ): Promise<void> {
    await db.insert(kaggleAuditEvents).values({
      id: `kaud-${crypto.randomUUID().slice(0, 12)}`,
      tenantScope: normalizeTenantScope(entry.tenantScope),
      event: entry.event.slice(0, 80),
      runId: entry.runId ? entry.runId.slice(0, 120) : null,
      statusCode: entry.statusCode,
      callerIp: entry.callerIp.slice(0, 64),
      detail: entry.detail.slice(0, 600),
    });
  }

  async listAuditTrail(tenantScope?: string, limit = 30): Promise<KaggleAuditRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = tenantScope
      ? await db
          .select()
          .from(kaggleAuditEvents)
          .where(eq(kaggleAuditEvents.tenantScope, normalizeTenantScope(tenantScope)))
          .orderBy(desc(kaggleAuditEvents.createdAt))
          .limit(safeLimit)
      : await db
          .select()
          .from(kaggleAuditEvents)
          .orderBy(desc(kaggleAuditEvents.createdAt))
          .limit(safeLimit);

    return rows.map(mapAuditRow);
  }
}

export const defaultKagglePersistenceStore: KagglePersistenceStore = new PostgresKaggleRepository();
