import { isSafeExternalUrl, sanitizeBoundedString } from './validation.ts';

export const KAGGLE_PAYLOAD_LIMIT_BYTES = 262_144; // 256 KB strict limit
export const KAGGLE_COLLECTION_NAME = 'kaggle_runs';
export const KAGGLE_RUN_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;

export type KaggleRunStatus = 'completed' | 'running' | 'failed' | 'aborted';

export interface KaggleMetricEntry {
  name: string;
  value: number;
  unit?: string;
}

export interface KaggleDatasetProvenance {
  datasetRef: string;
  version: string;
  sourceUrl: string;
  checksumSha256: string;
  license: string;
}

export interface KaggleExperimentRun {
  runId: string;
  ownerUid: string;
  tenantId: string;
  experimentName: string;
  notebookSlug: string;
  modelName: string;
  framework: string;
  status: KaggleRunStatus;
  datasetProvenance: KaggleDatasetProvenance;
  metrics: Record<string, number>;
  resultSummary: string;
  runTimestamp: string;
  ingestedAt: string;
  sourceChannel: 'kaggle_webhook_staged' | 'direct_client_import';
}

export interface KaggleValidationResult {
  valid: boolean;
  error?: string;
  normalized?: Omit<KaggleExperimentRun, 'ownerUid' | 'ingestedAt' | 'sourceChannel'>;
}

export const KAGGLE_ALLOWED_STATUSES: readonly KaggleRunStatus[] = [
  'completed',
  'running',
  'failed',
  'aborted',
];

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function containsUnsafeOperatorKeys(obj: unknown, depth = 0): boolean {
  if (depth > 6 || !obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) {
    return obj.some((item) => containsUnsafeOperatorKeys(item, depth + 1));
  }
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key) || key.startsWith('$')) {
      return true;
    }
    if (containsUnsafeOperatorKeys(value, depth + 1)) {
      return true;
    }
  }
  return false;
}

export function validateKaggleRunPayload(raw: unknown): KaggleValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, error: 'Request body must be a JSON object.' };
  }

  if (containsUnsafeOperatorKeys(raw)) {
    return { valid: false, error: 'Payload contains prohibited prototype or operator keys.' };
  }

  const body = raw as Record<string, unknown>;
  const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
  if (!KAGGLE_RUN_ID_REGEX.test(runId)) {
    return {
      valid: false,
      error: 'runId is required and must be 3–128 alphanumeric, underscore, or hyphen characters.',
    };
  }

  const experimentName = sanitizeBoundedString(
    typeof body.experimentName === 'string' ? body.experimentName : '',
    160
  );
  if (!experimentName) {
    return { valid: false, error: 'experimentName is required (1–160 characters).' };
  }

  const notebookSlug = sanitizeBoundedString(
    typeof body.notebookSlug === 'string' ? body.notebookSlug : 'unspecified-notebook',
    160
  );
  const modelName = sanitizeBoundedString(
    typeof body.modelName === 'string' ? body.modelName : '',
    120
  );
  if (!modelName) {
    return { valid: false, error: 'modelName is required (1–120 characters).' };
  }

  const framework = sanitizeBoundedString(
    typeof body.framework === 'string' ? body.framework : 'pytorch',
    64
  );

  const rawStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : 'completed';
  if (!KAGGLE_ALLOWED_STATUSES.includes(rawStatus as KaggleRunStatus)) {
    return {
      valid: false,
      error: `status must be one of: ${KAGGLE_ALLOWED_STATUSES.join(', ')}.`,
    };
  }

  const rawProv =
    body.datasetProvenance && typeof body.datasetProvenance === 'object' && !Array.isArray(body.datasetProvenance)
      ? (body.datasetProvenance as Record<string, unknown>)
      : null;

  if (!rawProv) {
    return {
      valid: false,
      error: 'datasetProvenance object is required (must include datasetRef).',
    };
  }

  const datasetRef = sanitizeBoundedString(
    typeof rawProv.datasetRef === 'string' ? rawProv.datasetRef : '',
    200
  );
  if (!datasetRef) {
    return { valid: false, error: 'datasetProvenance.datasetRef is required (1–200 characters).' };
  }

  const sourceUrlRaw = typeof rawProv.sourceUrl === 'string' ? rawProv.sourceUrl.trim() : '';
  if (sourceUrlRaw && !isSafeExternalUrl(sourceUrlRaw)) {
    return {
      valid: false,
      error: 'datasetProvenance.sourceUrl must be a valid https:// or http:// URL.',
    };
  }

  const rawMetrics = body.metrics;
  if (!rawMetrics || typeof rawMetrics !== 'object' || Array.isArray(rawMetrics)) {
    return { valid: false, error: 'metrics must be a non-empty key/number object.' };
  }

  const metricEntries = Object.entries(rawMetrics as Record<string, unknown>);
  if (metricEntries.length === 0 || metricEntries.length > 32) {
    return { valid: false, error: 'metrics must contain between 1 and 32 numeric entries.' };
  }

  const metrics: Record<string, number> = {};
  for (const [k, v] of metricEntries) {
    const cleanKey = k.trim();
    if (!/^[a-zA-Z0-9_.-]{1,48}$/.test(cleanKey)) {
      return { valid: false, error: `Invalid metric key "${k}". Use alphanumeric, _, -, or .` };
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return { valid: false, error: `Metric "${cleanKey}" must be a finite number.` };
    }
    metrics[cleanKey] = Number(v.toFixed(6));
  }

  const resultSummary = sanitizeBoundedString(
    typeof body.resultSummary === 'string' ? body.resultSummary : '',
    2000
  );
  if (!resultSummary) {
    return { valid: false, error: 'resultSummary is required (1–2000 characters).' };
  }

  const rawTs = typeof body.runTimestamp === 'string' ? body.runTimestamp.trim() : '';
  const parsedTs = rawTs ? new Date(rawTs) : new Date();
  if (Number.isNaN(parsedTs.getTime())) {
    return { valid: false, error: 'runTimestamp must be a valid ISO-8601 timestamp.' };
  }

  const tenantIdRaw = typeof body.tenantId === 'string' ? body.tenantId.trim() : 'default';
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tenantIdRaw)) {
    return { valid: false, error: 'tenantId must be 1–64 alphanumeric, underscore, or hyphen characters.' };
  }

  return {
    valid: true,
    normalized: {
      runId,
      tenantId: tenantIdRaw,
      experimentName,
      notebookSlug,
      modelName,
      framework,
      status: rawStatus as KaggleRunStatus,
      datasetProvenance: {
        datasetRef,
        version: sanitizeBoundedString(typeof rawProv.version === 'string' ? rawProv.version : 'v1', 64),
        sourceUrl: sourceUrlRaw.slice(0, 512),
        checksumSha256: sanitizeBoundedString(
          typeof rawProv.checksumSha256 === 'string' ? rawProv.checksumSha256 : '',
          128
        ),
        license: sanitizeBoundedString(
          typeof rawProv.license === 'string' ? rawProv.license : 'unspecified',
          80
        ),
      },
      metrics,
      resultSummary,
      runTimestamp: parsedTs.toISOString(),
    },
  };
}
