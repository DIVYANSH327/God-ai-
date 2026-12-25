import { apiFetch } from '../shared/apiFetch';
import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CloudUpload,
  Copy,
  Database,
  ExternalLink,
  FlaskConical,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { sanitizeClientErrorMessage } from '../lib/piiRedaction';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import {
  KAGGLE_COLLECTION_NAME,
  KAGGLE_PAYLOAD_LIMIT_BYTES,
  validateKaggleRunPayload,
  type KaggleExperimentRun,
} from '../shared/kaggleValidation';

interface KaggleHealthResponse {
  status: string;
  application: string;
  version: string;
  timestamp: string;
  integration: {
    collection: string;
    ingestTokenConfigured: boolean;
    firebaseConfigured: boolean;
    firebaseProjectId: string | null;
    firestoreDatabaseId: string | null;
    geminiConfigured: boolean;
    payloadLimitBytes: number;
    rateLimitPerMinute: number;
    firestoreAccessMode: string;
    serverSideFirestoreWriteSupported: boolean;
    starterTierLimitationNote: string;
    stagedRunsPendingClientSync: number;
    replayProtectionEnabled?: boolean;
    strictReplayHeadersRequired?: boolean;
    maxTimestampSkewSeconds?: number;
    hmacSignatureSupported?: string;
  };
  configurationIssues: string[];
}

interface KaggleAuditEntry {
  id: string;
  timestamp: string;
  event: string;
  runId?: string;
  statusCode: number;
  detail: string;
}

const SAMPLE_SCHEMA_TEMPLATE = `{
  "runId": "kaggle-exp-2026-001",
  "experimentName": "Enter your real Kaggle experiment name",
  "notebookSlug": "username/notebook-slug",
  "modelName": "lightgbm-4.5",
  "framework": "lightgbm",
  "status": "completed",
  "datasetProvenance": {
    "datasetRef": "kaggle/dataset-owner/dataset-name",
    "version": "v1",
    "sourceUrl": "https://www.kaggle.com/datasets/owner/name",
    "checksumSha256": "sha256-digest",
    "license": "CC-BY-4.0"
  },
  "metrics": {
    "val_f1": 0.0,
    "val_loss": 0.0
  },
  "resultSummary": "Paste verified metrics and findings from your Kaggle run.",
  "runTimestamp": "2026-11-25T00:00:00Z"
}`;

export const KaggleLabView: React.FC = () => {
  const { firebaseUser, recordAuditEvent, signInWithGoogle } = useGodWorkspace();

  const [health, setHealth] = useState<KaggleHealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [loadingHealth, setLoadingHealth] = useState<boolean>(true);

  const [runs, setRuns] = useState<KaggleExperimentRun[]>([]);
  const [stagedRuns, setStagedRuns] = useState<KaggleExperimentRun[]>([]);
  const [serverAudit, setServerAudit] = useState<KaggleAuditEntry[]>([]);
  const [selectedRun, setSelectedRun] = useState<KaggleExperimentRun | null>(null);
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('all');

  const [showImport, setShowImport] = useState<boolean>(false);
  const [importJson, setImportJson] = useState<string>(SAMPLE_SCHEMA_TEMPLATE);
  const [actionMsg, setActionMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [copiedSnippet, setCopiedSnippet] = useState<boolean>(false);

  const loadHealthAndStaged = useCallback(async () => {
    setLoadingHealth(true);
    setHealthError(null);
    try {
      const resp = await apiFetch('/api/integrations/kaggle/health');
      const data = (await resp.json()) as KaggleHealthResponse;
      if (!resp.ok) throw new Error(`Health check failed (HTTP ${resp.status}).`);
      setHealth(data);

      if (firebaseUser) {
        const idToken = await firebaseUser.getIdToken();
        const stagedResp = await apiFetch('/api/integrations/kaggle/staged', {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        if (stagedResp.ok) {
          const stagedData = (await stagedResp.json()) as {
            stagedRuns?: KaggleExperimentRun[];
            auditTrail?: KaggleAuditEntry[];
          };
          setStagedRuns(stagedData.stagedRuns || []);
          setServerAudit(stagedData.auditTrail || []);
        }
      }
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : 'Unable to reach Kaggle health endpoint.');
    } finally {
      setLoadingHealth(false);
    }
  }, [firebaseUser]);

  useEffect(() => {
    void loadHealthAndStaged();
  }, [loadHealthAndStaged]);

  // Real-time Firestore subscription to kaggle_runs owned by the signed-in operator
  useEffect(() => {
    if (!firebaseUser) {
      setRuns([]);
      return;
    }

    const q = query(
      collection(db, KAGGLE_COLLECTION_NAME),
      where('ownerUid', '==', firebaseUser.uid),
      orderBy('createdAt', 'desc')
    );

    const unsub = onSnapshot(
      q,
      (snap) => {
        const items: KaggleExperimentRun[] = snap.docs.map((d) => {
          const data = d.data();
          return {
            runId: String(data.runId || d.id),
            ownerUid: String(data.ownerUid || ''),
            tenantId: String(data.tenantId || 'default'),
            experimentName: String(data.experimentName || ''),
            notebookSlug: String(data.notebookSlug || ''),
            modelName: String(data.modelName || ''),
            framework: String(data.framework || ''),
            status: (data.status as KaggleExperimentRun['status']) || 'completed',
            datasetProvenance: (data.datasetProvenance as KaggleExperimentRun['datasetProvenance']) || {
              datasetRef: 'unspecified',
              version: 'v1',
              sourceUrl: '',
              checksumSha256: '',
              license: 'unspecified',
            },
            metrics: (data.metrics as Record<string, number>) || {},
            resultSummary: String(data.resultSummary || ''),
            runTimestamp: String(data.runTimestamp || ''),
            ingestedAt: data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : String(data.runTimestamp || ''),
            sourceChannel:
              data.sourceChannel === 'kaggle_webhook_staged'
                ? 'kaggle_webhook_staged'
                : 'direct_client_import',
          };
        });
        setRuns(items);
        if (items.length > 0 && !selectedRun) {
          setSelectedRun(items[0]);
        }
      },
      (err) => {
        // Surface clear, PII-redacted error without throwing out of snapshot listener
        const safeMsg = sanitizeClientErrorMessage(err);
        console.error('kaggle_runs listener error:', safeMsg);
        setActionMsg({
          type: 'err',
          text: `Firestore read error on ${KAGGLE_COLLECTION_NAME}: ${safeMsg}`,
        });
      }
    );

    return () => unsub();
  }, [firebaseUser, selectedRun]);

  const commitRunToFirestore = async (
    rawObj: unknown,
    sourceChannel: 'kaggle_webhook_staged' | 'direct_client_import'
  ): Promise<{ ok: boolean; error?: string; runId?: string }> => {
    if (!firebaseUser) {
      return { ok: false, error: 'Sign in with Google to persist runs into Firestore kaggle_runs.' };
    }

    const encodedBytes = new TextEncoder().encode(JSON.stringify(rawObj)).length;
    if (encodedBytes > KAGGLE_PAYLOAD_LIMIT_BYTES) {
      return { ok: false, error: 'Payload exceeds the strict 256 KB limit.' };
    }

    const check = validateKaggleRunPayload(rawObj);
    if (!check.valid || !check.normalized) {
      return { ok: false, error: check.error || 'Invalid experiment payload.' };
    }

    const docRef = doc(db, KAGGLE_COLLECTION_NAME, check.normalized.runId);
    try {
      const existingSnap = await getDoc(docRef);
      if (existingSnap.exists()) {
        return {
          ok: false,
          error: `Duplicate runId "${check.normalized.runId}" already exists in Firestore ${KAGGLE_COLLECTION_NAME}.`,
        };
      }

      await setDoc(docRef, {
        ...check.normalized,
        ownerUid: firebaseUser.uid,
        sourceChannel,
        createdAt: serverTimestamp(),
      });

      await recordAuditEvent({
        action: 'KAGGLE_RUN_PERSISTED',
        category: 'kaggle',
        severity: 'info',
        summary: `Stored Kaggle run ${check.normalized.runId} (${check.normalized.modelName}) in Firestore ${KAGGLE_COLLECTION_NAME}.`,
      });

      return { ok: true, runId: check.normalized.runId };
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.CREATE, `${KAGGLE_COLLECTION_NAME}/${check.normalized.runId}`);
      } catch (wrapped) {
        return {
          ok: false,
          error: wrapped instanceof Error ? wrapped.message : 'Firestore write failed.',
        };
      }
    }
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionMsg(null);
    setSubmitting(true);
    try {
      const parsed = JSON.parse(importJson);
      const res = await commitRunToFirestore(parsed, 'direct_client_import');
      if (!res.ok) {
        setActionMsg({ type: 'err', text: res.error || 'Import failed.' });
      } else {
        setActionMsg({
          type: 'ok',
          text: `Saved real experiment run "${res.runId}" to Cloud Firestore (${KAGGLE_COLLECTION_NAME}).`,
        });
        setShowImport(false);
      }
    } catch {
      setActionMsg({ type: 'err', text: 'Invalid JSON syntax. Please paste valid JSON.' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSyncStagedRun = async (staged: KaggleExperimentRun) => {
    setActionMsg(null);
    setSubmitting(true);
    try {
      const res = await commitRunToFirestore(staged, 'kaggle_webhook_staged');
      if (!res.ok) {
        setActionMsg({ type: 'err', text: res.error || 'Sync failed.' });
        return;
      }
      if (firebaseUser) {
        const idToken = await firebaseUser.getIdToken();
        await apiFetch(`/api/integrations/kaggle/staged/${encodeURIComponent(staged.runId)}/ack`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${idToken}` },
        });
      }
      setActionMsg({
        type: 'ok',
        text: `Synced staged webhook run "${staged.runId}" into Firestore ${KAGGLE_COLLECTION_NAME}.`,
      });
      await loadHealthAndStaged();
    } finally {
      setSubmitting(false);
    }
  };

  const appOrigin =
    typeof window !== 'undefined' ? window.location.origin : 'https://your-cloud-run-url';

  const pythonPushSnippet = `import hashlib, hmac, json, os, time, uuid, requests

# Configure GOD_INGEST_TOKEN in Kaggle Secrets (Add-ons -> Secrets)
GOD_URL = "${appOrigin}/api/integrations/kaggle/runs"
TOKEN = os.environ["GOD_INGEST_TOKEN"]

payload = {
    "runId": "kaggle-run-unique-001",
    "experimentName": "My Real Kaggle Experiment",
    "notebookSlug": "owner/notebook-name",
    "modelName": "xgboost-2.1",
    "framework": "xgboost",
    "status": "completed",
    "datasetProvenance": {
        "datasetRef": "kaggle/owner/dataset-name",
        "version": "v1",
        "sourceUrl": "https://www.kaggle.com/datasets/owner/dataset-name",
        "checksumSha256": "<dataset-sha256>",
        "license": "CC-BY-4.0"
    },
    "metrics": {"val_f1": 0.914, "val_auc": 0.968},
    "resultSummary": "5-fold CV completed on Kaggle GPU P100.",
    "runTimestamp": "2026-11-25T00:00:00Z"
}

req_id = f"kgl-{uuid.uuid4()}"
ts = str(int(time.time()))
raw_body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
sig = hmac.new(
    TOKEN.encode("utf-8"),
    f"{ts}.{req_id}.".encode("utf-8") + raw_body,
    hashlib.sha384,
).hexdigest()

resp = requests.post(
    GOD_URL,
    data=raw_body,
    headers={
        "Content-Type": "application/json",
        "Authorization": f"Bearer {TOKEN}",
        "X-GOD-Request-Id": req_id,
        "X-GOD-Timestamp": ts,
        "X-GOD-Signature": f"sha384={sig}",
    },
    timeout=15,
)
print(resp.status_code, resp.json())`;

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(pythonPushSnippet);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      // Clipboard unavailable
    }
  };

  const filteredRuns = runs.filter((r) => {
    if (statusFilter !== 'all' && r.status !== statusFilter) return false;
    if (!searchTerm.trim()) return true;
    const q = searchTerm.toLowerCase();
    return (
      r.runId.toLowerCase().includes(q) ||
      r.experimentName.toLowerCase().includes(q) ||
      r.modelName.toLowerCase().includes(q) ||
      r.datasetProvenance.datasetRef.toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-mono text-slate-400">
            <FlaskConical className="w-3.5 h-3.5 text-blue-400" />
            <span>Cloud Run Production Readiness · Firestore Collection: kaggle_runs</span>
          </div>
          <h1 className="text-2xl font-bold text-white tracking-tight">Kaggle Research Lab</h1>
          <p className="text-sm text-slate-400 max-w-2xl">
            Authenticated experiment ingestion, dataset provenance tracking, and model metric
            history. Zero fabricated runs are displayed—only verified experiments stored in
            Firestore <code className="text-slate-300">kaggle_runs</code>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadHealthAndStaged()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-slate-200 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingHealth ? 'animate-spin' : ''}`} />
            <span>Refresh Health</span>
          </button>

          <button
            type="button"
            onClick={() => setShowImport((v) => !v)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
          >
            <CloudUpload className="w-3.5 h-3.5" />
            <span>{showImport ? 'Close Importer' : 'Import Experiment JSON'}</span>
          </button>
        </div>
      </div>

      {/* Integration Health & Honest Starter Tier Status */}
      <section className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-semibold text-white">
              Endpoint &amp; Configuration Health (GET /api/integrations/kaggle/health)
            </h2>
          </div>
          <span className="text-xs font-mono text-slate-400 tabular-nums">
            Limit: 256 KB · Rate: {health?.integration.rateLimitPerMinute ?? 30} req/min · Replay
            Guard: ±{health?.integration.maxTimestampSkewSeconds ?? 300}s · HMAC-SHA-384
          </span>
        </div>

        {healthError && (
          <p className="text-xs text-red-300 bg-red-950/30 border border-red-500/25 rounded-lg px-3 py-2">
            {healthError}
          </p>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 pt-1">
          <div className="space-y-1 border-t border-white/[0.07] pt-3">
            <span className="text-xs text-slate-500">GOD_INGEST_TOKEN</span>
            <p
              className={`text-sm font-semibold ${
                health?.integration.ingestTokenConfigured ? 'text-emerald-400' : 'text-amber-300'
              }`}
            >
              {loadingHealth
                ? 'Checking...'
                : health?.integration.ingestTokenConfigured
                  ? 'Configured (Server-Only)'
                  : 'Missing Server Secret'}
            </p>
          </div>

          <div className="space-y-1 border-t border-white/[0.07] pt-3">
            <span className="text-xs text-slate-500">Firebase Project &amp; DB</span>
            <p className="text-sm font-mono text-slate-200 truncate">
              {health?.integration.firebaseProjectId || 'Unconfigured'}
            </p>
            <p className="text-[11px] font-mono text-slate-500 truncate">
              {health?.integration.firestoreDatabaseId || '—'}
            </p>
          </div>

          <div className="space-y-1 border-t border-white/[0.07] pt-3">
            <span className="text-xs text-slate-500">Firestore Write Mode</span>
            <p className="text-sm font-semibold text-blue-300">Client SDK (Starter Tier)</p>
            <p className="text-[11px] text-slate-400">
              Admin SDK server writes require Cloud project upgrade
            </p>
          </div>

          <div className="space-y-1 border-t border-white/[0.07] pt-3">
            <span className="text-xs text-slate-500">Persisted / Staged Runs</span>
            <p className="text-sm font-mono text-white tabular-nums">
              {runs.length} in Firestore · {stagedRuns.length} staged
            </p>
          </div>
        </div>

        {health && health.configurationIssues.length > 0 && (
          <div className="rounded-lg bg-amber-950/25 border border-amber-500/25 p-3.5 space-y-1.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>Required Configuration Before External Kaggle Push</span>
            </div>
            <ul className="text-xs text-amber-100/90 space-y-1">
              {health.configurationIssues.map((issue, idx) => (
                <li key={idx}>· {issue}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="rounded-lg bg-[#090c14] border border-white/[0.07] p-3.5 text-xs text-slate-300 leading-relaxed flex flex-wrap items-center justify-between gap-3">
          <span>
            <strong className="text-white">Starter Tier Firebase Notice:</strong> Direct
            server-side Firestore writes via Firebase Admin SDK are unavailable on Google-hosted
            Starter Tier projects. You can import or sync verified Kaggle runs into{' '}
            <code className="text-blue-300">kaggle_runs</code> right now while signed in, or
            upgrade project <code className="text-slate-200">gen-lang-client-0567918419</code>{' '}
            in-place to a user-owned Google Cloud project for unattended server-side writes.
          </span>
          <a
            href="https://docs.cloud.google.com/docs/starter-tier"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-blue-400 hover:underline whitespace-nowrap shrink-0"
          >
            <span>Starter Tier Upgrade Docs</span>
            <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      </section>

      {actionMsg && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs flex items-center gap-2 ${
            actionMsg.type === 'ok'
              ? 'bg-emerald-950/30 border-emerald-500/30 text-emerald-200'
              : 'bg-red-950/30 border-red-500/30 text-red-200'
          }`}
        >
          {actionMsg.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
          )}
          <span>{actionMsg.text}</span>
        </div>
      )}

      {/* Staged Webhook Runs Pending Authenticated Client Firestore Sync */}
      {stagedRuns.length > 0 && (
        <section className="rounded-xl bg-[#0f131c] border border-blue-500/30 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">
              Verified Webhook Runs Awaiting Firestore Commit ({stagedRuns.length})
            </h2>
            <span className="text-xs text-slate-400">
              Authenticated via GOD_INGEST_TOKEN
            </span>
          </div>
          <div className="divide-y divide-white/[0.06]">
            {stagedRuns.map((st) => (
              <div
                key={st.runId}
                className="py-3 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-white truncate">{st.experimentName}</p>
                  <p className="text-xs font-mono text-slate-400">
                    {st.runId} · {st.modelName} · {st.datasetProvenance.datasetRef}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={submitting || !firebaseUser}
                  onClick={() => void handleSyncStagedRun(st)}
                  className="px-3.5 py-1.5 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  Commit to Firestore kaggle_runs
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Direct Client JSON Import Panel */}
      {showImport && (
        <form
          onSubmit={handleImportSubmit}
          className="rounded-xl bg-[#0f131c] border border-white/[0.1] p-5 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">
              Import Verified Kaggle Experiment Report (Firestore kaggle_runs)
            </h2>
            <span className="text-xs font-mono text-slate-400">Strict 256 KB &amp; duplicate runId check</span>
          </div>
          <textarea
            rows={12}
            value={importJson}
            onChange={(e) => setImportJson(e.target.value)}
            aria-label="Kaggle experiment JSON report"
            className="w-full p-3.5 text-xs font-mono bg-[#07090f] border border-white/[0.1] rounded-lg text-slate-200 focus:outline-none focus:border-blue-500"
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            {!firebaseUser ? (
              <button
                type="button"
                onClick={signInWithGoogle}
                className="px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg cursor-pointer"
              >
                Sign in with Google to Save
              </button>
            ) : (
              <span className="text-xs text-slate-400">
                Owner UID: <code className="text-slate-300">{firebaseUser.uid}</code>
              </span>
            )}
            <button
              type="submit"
              disabled={submitting || !firebaseUser}
              className="px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Validating & Saving...' : 'Validate & Store in kaggle_runs'}
            </button>
          </div>
        </form>
      )}

      {/* Main Experiment History & Detail Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Database className="w-4 h-4 text-blue-400" />
              <h2 className="text-sm font-semibold text-white">
                Experiment History ({filteredRuns.length})
              </h2>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Filter by runId, model, dataset..."
                aria-label="Filter Kaggle runs"
                className="px-3 py-1.5 text-xs bg-[#090b10] border border-white/[0.1] rounded-lg text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
              />
              <select
                aria-label="Filter by run status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="px-2.5 py-1.5 text-xs bg-[#090b10] border border-white/[0.1] rounded-lg text-slate-200"
              >
                <option value="all">All Status</option>
                <option value="completed">Completed</option>
                <option value="running">Running</option>
                <option value="failed">Failed</option>
                <option value="aborted">Aborted</option>
              </select>
            </div>
          </div>

          {!firebaseUser ? (
            <div className="py-12 text-center space-y-3 border-t border-white/[0.06]">
              <p className="text-sm text-slate-400">
                Sign in with Google to view and store your owner-isolated Kaggle experiment history
                in Cloud Firestore.
              </p>
              <button
                type="button"
                onClick={signInWithGoogle}
                className="px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg cursor-pointer"
              >
                Sign in with Google
              </button>
            </div>
          ) : filteredRuns.length === 0 ? (
            <div className="py-12 text-center space-y-2 border-t border-white/[0.06]">
              <p className="text-sm font-medium text-slate-200">
                No Kaggle experiment runs recorded yet
              </p>
              <p className="text-xs text-slate-400 max-w-md mx-auto">
                No synthetic placeholder experiments are shown. Push a real report from a Kaggle
                notebook to <code className="text-slate-300">POST /api/integrations/kaggle/runs</code>{' '}
                or click <strong>Import Experiment JSON</strong> above.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto border-t border-white/[0.06]">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-white/[0.07] text-slate-500 font-medium">
                    <th className="py-2.5 pr-3">Experiment / Run ID</th>
                    <th className="py-2.5 pr-3">Model</th>
                    <th className="py-2.5 pr-3">Status</th>
                    <th className="py-2.5 text-right">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {filteredRuns.map((run) => {
                    const isSelected = selectedRun?.runId === run.runId;
                    return (
                      <tr
                        key={run.runId}
                        onClick={() => setSelectedRun(run)}
                        className={`cursor-pointer transition-colors ${
                          isSelected ? 'bg-blue-600/15' : 'hover:bg-white/[0.03]'
                        }`}
                      >
                        <td className="py-3 pr-3">
                          <div className="font-medium text-white">{run.experimentName}</div>
                          <div className="font-mono text-[11px] text-slate-400">{run.runId}</div>
                        </td>
                        <td className="py-3 pr-3 text-slate-300">
                          <div>{run.modelName}</div>
                          <div className="text-[11px] text-slate-500">{run.framework}</div>
                        </td>
                        <td className="py-3 pr-3 font-mono">
                          <span
                            className={
                              run.status === 'completed'
                                ? 'text-emerald-400'
                                : run.status === 'failed'
                                  ? 'text-red-400'
                                  : 'text-amber-300'
                            }
                          >
                            {run.status}
                          </span>
                        </td>
                        <td className="py-3 text-right font-mono text-slate-400 tabular-nums whitespace-nowrap">
                          {run.runTimestamp
                            ? new Date(run.runTimestamp).toLocaleString([], {
                                month: 'short',
                                day: 'numeric',
                                hour: '2-digit',
                                minute: '2-digit',
                              })
                            : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Selected Experiment Provenance & Metrics Inspector */}
        <div className="lg:col-span-5 space-y-5">
          <div className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-4">
            <h2 className="text-sm font-semibold text-white">
              Dataset Provenance &amp; Model Metrics
            </h2>

            {!selectedRun ? (
              <p className="text-xs text-slate-400 py-6 border-t border-white/[0.06]">
                Select an experiment run from the table to inspect dataset provenance, SHA-256
                checksums, model metrics, and summary results.
              </p>
            ) : (
              <div className="space-y-4 border-t border-white/[0.06] pt-4 text-xs">
                <div>
                  <p className="text-base font-semibold text-white">{selectedRun.experimentName}</p>
                  <p className="font-mono text-slate-400">
                    {selectedRun.runId} · {selectedRun.notebookSlug}
                  </p>
                </div>

                <div className="space-y-1.5 border-t border-white/[0.06] pt-3">
                  <span className="font-semibold text-slate-300">Dataset Provenance</span>
                  <div className="grid grid-cols-2 gap-2 text-slate-400">
                    <span>Reference:</span>
                    <span className="font-mono text-slate-200 truncate">
                      {selectedRun.datasetProvenance.datasetRef}
                    </span>
                    <span>Version / License:</span>
                    <span className="font-mono text-slate-200">
                      {selectedRun.datasetProvenance.version} · {selectedRun.datasetProvenance.license}
                    </span>
                    <span>Checksum:</span>
                    <span className="font-mono text-slate-300 truncate">
                      {selectedRun.datasetProvenance.checksumSha256 || 'Not provided'}
                    </span>
                  </div>
                </div>

                <div className="space-y-2 border-t border-white/[0.06] pt-3">
                  <span className="font-semibold text-slate-300">Model Metrics</span>
                  <div className="grid grid-cols-2 gap-2">
                    {Object.entries(selectedRun.metrics).map(([metricKey, metricVal]) => (
                      <div
                        key={metricKey}
                        className="px-3 py-2 rounded-lg bg-[#090c14] border border-white/[0.06] flex items-center justify-between gap-2"
                      >
                        <span className="font-mono text-slate-400 truncate">{metricKey}</span>
                        <span className="font-mono font-semibold text-blue-300 tabular-nums">
                          {metricVal}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-1 border-t border-white/[0.06] pt-3">
                  <span className="font-semibold text-slate-300">Results Summary</span>
                  <p className="text-slate-300 leading-relaxed">{selectedRun.resultSummary}</p>
                </div>
              </div>
            )}
          </div>

          {/* Kaggle Notebook Python Push Snippet */}
          <div className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-blue-400" />
                <h2 className="text-sm font-semibold text-white">Kaggle Notebook Push Client</h2>
              </div>
              <button
                type="button"
                onClick={() => void handleCopySnippet()}
                className="inline-flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{copiedSnippet ? 'Copied' : 'Copy Python'}</span>
              </button>
            </div>
            <pre className="p-3 rounded-lg bg-[#07090f] border border-white/[0.06] text-[11px] font-mono text-slate-300 overflow-x-auto max-h-56">
              {pythonPushSnippet}
            </pre>

            {serverAudit.length > 0 && (
              <div className="pt-2 border-t border-white/[0.06] space-y-1.5">
                <span className="text-xs font-semibold text-slate-300">
                  Recent Ingestion Audit Events ({serverAudit.length})
                </span>
                <div className="max-h-32 overflow-y-auto space-y-1 text-[11px] font-mono text-slate-400">
                  {serverAudit.slice(0, 8).map((ev) => (
                    <div key={ev.id} className="flex items-center justify-between gap-2">
                      <span className="truncate">
                        [{ev.statusCode}] {ev.event}: {ev.detail}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
