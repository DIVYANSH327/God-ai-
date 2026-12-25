import { apiFetch } from '../../shared/apiFetch';
import React, { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  Lock,
  Send,
  Shield,
  ShieldAlert,
  Loader2,
} from 'lucide-react';
import { CYBER_AGENT_TASKS, evaluateCyberAgentPolicy } from '../../godx-llm/cyberAgentPolicy';
import { computeLiveModelVersions, getModelCandidateById } from '../../godx-llm/modelCatalogue';
import { exportDatasetContent, splitDatasetDeterministic } from '../../godx-llm/dataFactory';
import { GODX_V02_DATASET_METADATA } from '../../godx-llm/v02CyberDataset';
import { exportHeldOutBenchmarkJsonl, HELD_OUT_EVAL_SUITE } from '../../godx-llm/evaluationEngine';
import { generateColabNotebookObject, generateTrainingPythonScript } from '../../godx-llm/trainingLab';
import { HOSTED_DEV_GEMINI_MODEL } from '../../godx-llm/runtimeProviders';
import type {
  CyberTaskType,
  DatasetFormat,
  DatasetQualityAuditReport,
  DatasetRecord,
  KnowledgeSearchHit,
  ModelRuntimeId,
  TrainingConfig,
} from '../../godx-llm/types';

function downloadFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export interface CyberAgentPanelProps {
  selectedBaseModelId: string;
  selectedProviderId: ModelRuntimeId;
  isSignedIn: boolean;
  emergencyStop: boolean;
  getAuthToken: () => Promise<string | null>;
}

interface CyberResponseState {
  answer: string;
  modelUsed: string;
  providerLabel: string;
  provenanceNotice: string;
  approvedScopeRecorded: string | null;
  citations: KnowledgeSearchHit[];
}

export const CyberAgentPanel: React.FC<CyberAgentPanelProps> = ({
  selectedBaseModelId,
  selectedProviderId,
  isSignedIn,
  emergencyStop,
  getAuthToken,
}) => {
  const [taskType, setTaskType] = useState<CyberTaskType>('explain_alert');
  const [prompt, setPrompt] = useState(CYBER_AGENT_TASKS[0].samplePrompt);
  const [authorizationConfirmed, setAuthorizationConfirmed] = useState(false);
  const [approvedTargetScope, setApprovedTargetScope] = useState('');
  const [includeKnowledgeContext, setIncludeKnowledgeContext] = useState(true);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<CyberResponseState | null>(null);

  const activeTask = CYBER_AGENT_TASKS.find((t) => t.id === taskType) ?? CYBER_AGENT_TASKS[0];

  const handleSelectTask = (nextTask: CyberTaskType) => {
    setTaskType(nextTask);
    const spec = CYBER_AGENT_TASKS.find((t) => t.id === nextTask);
    if (spec) {
      setPrompt(spec.samplePrompt);
    }
    setErrorMsg(null);
  };

  const handleRunCyberAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const policyCheck = evaluateCyberAgentPolicy({
      taskType,
      prompt,
      providerId: selectedProviderId,
      selectedBaseModelId,
      authorizationConfirmed,
      approvedTargetScope,
      includeKnowledgeContext,
      emergencyStop,
    });

    if (!policyCheck.allowed) {
      setErrorMsg(policyCheck.reason || 'Request blocked by GOD-X cybersecurity policy.');
      return;
    }

    if (!isSignedIn) {
      setErrorMsg(
        'Sign in with Google to run authenticated Cybersecurity Specialist Agent analysis via the hosted development provider.'
      );
      return;
    }

    const token = await getAuthToken();
    if (!token) {
      setErrorMsg('Unable to verify Firebase session token. Sign in with Google again.');
      return;
    }

    setLoading(true);
    try {
      const res = await apiFetch('/api/godx-llm/cyber-agent', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          taskType,
          prompt,
          providerId: 'gemini_hosted_dev',
          selectedBaseModelId,
          authorizationConfirmed,
          approvedTargetScope,
          includeKnowledgeContext,
          emergencyStop,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || `Cybersecurity Agent failed (HTTP ${res.status}).`);
        return;
      }
      setResult({
        answer: data.answer,
        modelUsed: data.modelUsed,
        providerLabel: data.providerLabel,
        provenanceNotice: data.provenanceNotice,
        approvedScopeRecorded: data.approvedScopeRecorded ?? null,
        citations: Array.isArray(data.citations) ? data.citations : [],
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error calling Cybersecurity Agent.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold text-white">Cybersecurity Specialist Agent</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Defensive analysis powered by configured hosted provider ({HOSTED_DEV_GEMINI_MODEL})
              during v0.2 preparation—never misrepresented as trained GOD-X weights. Shell command
              execution is permanently disabled.
            </p>
          </div>
          <span className="text-xs text-emerald-400 whitespace-nowrap shrink-0">
            Defensive Only · No Shell Exec
          </span>
        </div>

        {/* 10 Capability Presets */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
          {CYBER_AGENT_TASKS.map((task) => {
            const selected = task.id === taskType;
            return (
              <button
                key={task.id}
                type="button"
                onClick={() => handleSelectTask(task.id)}
                className={`min-h-[40px] px-2.5 py-2 rounded-xl text-xs font-medium text-left transition-colors cursor-pointer border ${
                  selected
                    ? 'bg-cyan-400/15 text-cyan-200 border-cyan-400/40'
                    : 'bg-[#080c14] text-slate-300 hover:text-white border-white/[0.06]'
                }`}
              >
                {task.label}
              </button>
            );
          })}
        </div>

        <form onSubmit={(e) => void handleRunCyberAgent(e)} className="space-y-4">
          <div className="text-xs text-slate-400">
            <strong className="text-slate-200">{activeTask.label}:</strong> {activeTask.description}
          </div>

          <div>
            <label htmlFor="cyber-agent-prompt" className="sr-only">
              Cybersecurity prompt, alert, log snippet, or code to review
            </label>
            <textarea
              id="cyber-agent-prompt"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Paste a security alert, authorized log snippet, CVE, or Python/TypeScript code for defensive review..."
              className="w-full rounded-xl bg-[#080c14] border border-white/[0.1] p-3 text-[16px] sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/50"
            />
          </div>

          {/* Explicit Authorization Gate for Active Testing / Lab Investigations */}
          {activeTask.requiresExplicitAuthorization && (
            <div
              data-testid="cyber-auth-scope-gate"
              className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3.5 space-y-3"
            >
              <div className="flex items-start gap-2 text-xs text-amber-200">
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                <p>
                  <strong>Authorization &amp; Approved Scope Required:</strong> Active lab
                  investigations require explicit written/owner authorization and a documented target
                  scope. Unrestricted shell execution remains disabled.
                </p>
              </div>
              <label className="flex items-center gap-2.5 text-xs text-slate-100 cursor-pointer">
                <input
                  type="checkbox"
                  checked={authorizationConfirmed}
                  onChange={(e) => setAuthorizationConfirmed(e.target.checked)}
                  className="accent-cyan-400 w-4 h-4"
                />
                <span>I confirm explicit authorization for this target scope.</span>
              </label>
              <div>
                <label htmlFor="approved-target-scope" className="block text-xs text-slate-300 mb-1">
                  Approved Target Scope (Required)
                </label>
                <input
                  id="approved-target-scope"
                  type="text"
                  value={approvedTargetScope}
                  onChange={(e) => setApprovedTargetScope(e.target.value)}
                  placeholder="e.g., isolated-home-lab 192.168.56.0/24"
                  className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.12] text-[16px] sm:text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/50"
                />
              </div>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={includeKnowledgeContext}
                onChange={(e) => setIncludeKnowledgeContext(e.target.checked)}
                className="accent-cyan-400 w-4 h-4"
              />
              <span>Attach cited GOD-X Knowledge Retrieval context (separate from model weights)</span>
            </label>

            <button
              type="submit"
              disabled={loading}
              className="min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 disabled:opacity-50 text-[#041017] transition-colors whitespace-nowrap cursor-pointer"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              <span>{loading ? 'Analyzing…' : 'Analyze with Cyber Agent'}</span>
            </button>
          </div>
        </form>

        {errorMsg && (
          <div
            data-testid="cyber-agent-error"
            className="rounded-xl bg-red-500/10 border border-red-500/30 p-3 text-xs text-red-200 flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
            <span>{errorMsg}</span>
          </div>
        )}
      </section>

      {result && (
        <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 pb-2 border-b border-white/[0.06]">
            <span className="inline-flex items-center gap-1.5 text-cyan-300 font-medium">
              <Shield className="w-4 h-4" />
              {result.providerLabel} ({result.modelUsed})
            </span>
            <span>{result.provenanceNotice}</span>
          </div>

          <div className="prose prose-invert prose-sm max-w-none text-slate-200">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{result.answer}</ReactMarkdown>
          </div>

          {result.citations.length > 0 && (
            <div className="pt-3 border-t border-white/[0.06] space-y-1.5">
              <p className="text-xs font-medium text-slate-300">
                Retrieved Knowledge Citations (Separate from Weights)
              </p>
              <ul className="space-y-1 text-xs text-slate-400">
                {result.citations.map((c) => (
                  <li key={c.documentId}>
                    {c.citationLabel} · Licence: {c.licence}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
    </div>
  );
};

export interface ModelVersionsPanelProps {
  auditReport: DatasetQualityAuditReport;
  realBaseVsFinetunedEvalExists?: boolean;
}

export const ModelVersionsPanel: React.FC<ModelVersionsPanelProps> = ({
  auditReport,
  realBaseVsFinetunedEvalExists = false,
}) => {
  const auditedUniqueCount = auditReport.approvedCount + auditReport.pendingReviewCount;
  const liveMilestones = useMemo(
    () =>
      computeLiveModelVersions({
        auditedUniqueCount,
        approvedUniqueCount: auditReport.approvedCount,
        pendingReviewCount: auditReport.pendingReviewCount,
        humanReviewedCount: auditReport.humanReviewedCount,
        targetCount: auditReport.targetRecordCount,
        qualityChecksPassed: auditReport.qualityChecksPassed,
        licenceMetadataVerified: auditReport.licenceMetadataVerified,
        notebookExecutedInSupportedEnv: false,
        realBaseVsFinetunedEvalExists,
      }),
    [auditReport, auditedUniqueCount, realBaseVsFinetunedEvalExists]
  );

  return (
    <div className="space-y-4" data-testid="model-versions-panel">
      <div>
        <h2 className="text-lg font-semibold text-white">GOD-X LLM Version Roadmap &amp; Strict Gates</h2>
        <p className="text-xs sm:text-sm text-slate-400">
          v0.2 is marked Ready only when all 4 release gates pass: 1,000 audited unique records,
          human review requirements satisfied, clean QLoRA execution on a supported GPU, and real
          base vs. fine-tuned held-out evaluation results.
        </p>
      </div>

      <div className="space-y-3">
        {liveMilestones.map((milestone) => {
          const completedCount = milestone.requiredDeliverables.filter((d) => d.completed).length;
          return (
            <section
              key={milestone.version}
              data-testid={`version-card-${milestone.version}`}
              className={`rounded-2xl p-4 sm:p-5 bg-[#0d121b] border ${
                milestone.status === 'in_progress'
                  ? 'border-cyan-400/40'
                  : milestone.status === 'ready'
                    ? 'border-emerald-500/35'
                    : 'border-white/[0.07]'
              } space-y-3`}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm sm:text-base font-semibold text-white">
                    GOD-X LLM {milestone.version} — {milestone.title}
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">{milestone.summary}</p>
                </div>
                <div className="text-xs font-mono tabular-nums whitespace-nowrap shrink-0">
                  {milestone.status === 'ready' ? (
                    <span className="inline-flex items-center gap-1.5 text-emerald-400">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Ready ({completedCount}/{milestone.requiredDeliverables.length})
                    </span>
                  ) : milestone.status === 'in_progress' ? (
                    <span className="inline-flex items-center gap-1.5 text-amber-300">
                      <Clock className="w-3.5 h-3.5" />
                      In Preparation ({completedCount}/{milestone.requiredDeliverables.length} Gates)
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-slate-500">
                      <Lock className="w-3.5 h-3.5" /> Locked Pending
                    </span>
                  )}
                </div>
              </div>

              <ul className="space-y-1.5 pt-2 border-t border-white/[0.06] text-xs">
                {milestone.requiredDeliverables.map((item) => (
                  <li key={item.label} className="flex items-start gap-2">
                    {item.completed ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                    ) : (
                      <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
                    )}
                    <span className={item.completed ? 'text-slate-200' : 'text-slate-400'}>
                      {item.label}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
};

export interface ExportPanelProps {
  records: DatasetRecord[];
  splitSeed: number;
  trainingConfig: TrainingConfig;
  auditReport: DatasetQualityAuditReport;
}

export const ExportPanel: React.FC<ExportPanelProps> = ({
  records,
  splitSeed,
  trainingConfig,
  auditReport,
}) => {
  const [selectedFormat, setSelectedFormat] = useState<DatasetFormat>('jsonl');
  const [lastExportNote, setLastExportNote] = useState<string | null>(null);

  const nonRejectedRecords = useMemo(
    () => records.filter((r) => r.validationStatus !== 'rejected'),
    [records]
  );
  const splits = splitDatasetDeterministic(nonRejectedRecords, { seed: splitSeed });
  const baseModel = getModelCandidateById(trainingConfig.baseModelId);
  const auditedUniqueCount = auditReport.approvedCount + auditReport.pendingReviewCount;

  const ollamaModelfile = `# GOD-X LLM — Future Local Ollama Modelfile Template (after external QLoRA & GGUF export)
# Base candidate: ${baseModel?.huggingFaceId ?? trainingConfig.baseModelId} (${baseModel?.licence ?? 'Apache-2.0'})
FROM ${baseModel?.ollamaTag ?? 'qwen2.5:3b-instruct'}
# Replace FROM with ./godx-llm-v0.2-q4_k_m.gguf once external QLoRA training & GGUF merge complete.
PARAMETER temperature 0.2
PARAMETER num_ctx 8192
SYSTEM """You are GOD-X, a defensive cybersecurity and general intelligence assistant. Cite retrieval context separately from trained knowledge and never execute unauthorized actions."""
`;

  const handleExportSplit = (splitName: 'all' | 'train' | 'validation' | 'test') => {
    const subset =
      splitName === 'train'
        ? splits.train
        : splitName === 'validation'
          ? splits.validation
          : splitName === 'test'
            ? splits.test
            : [...splits.train, ...splits.validation, ...splits.test];

    const ext = selectedFormat === 'markdown' ? 'md' : selectedFormat;
    const mime =
      selectedFormat === 'json' || selectedFormat === 'jsonl'
        ? 'application/json'
        : selectedFormat === 'csv'
          ? 'text/csv'
          : 'text/markdown';
    const content = exportDatasetContent(selectedFormat, subset, GODX_V02_DATASET_METADATA);
    const filename = `godx_${splitName}_${GODX_V02_DATASET_METADATA.version}.${ext}`;
    downloadFile(filename, content, mime);
    setLastExportNote(`Exported ${filename} (${subset.length} records, ${selectedFormat.toUpperCase()}).`);
  };

  const handleExportFrozenEval = () => {
    const jsonl = exportHeldOutBenchmarkJsonl(HELD_OUT_EVAL_SUITE);
    downloadFile('godx_held_out_eval_suite.jsonl', jsonl, 'application/json');
    setLastExportNote(
      `Exported godx_held_out_eval_suite.jsonl (${HELD_OUT_EVAL_SUITE.length} frozen unseen items).`
    );
  };

  const handleExportNotebook = () => {
    const nb = generateColabNotebookObject(trainingConfig);
    const filename = `${trainingConfig.runName}.ipynb`;
    downloadFile(filename, JSON.stringify(nb, null, 2), 'application/x-ipynb+json');
    setLastExportNote(`Exported Colab/Kaggle notebook ${filename}.`);
  };

  const handleExportPython = () => {
    const script = generateTrainingPythonScript(trainingConfig);
    const filename = `${trainingConfig.runName}.py`;
    downloadFile(filename, script, 'text/x-python');
    setLastExportNote(`Exported standalone PyTorch QLoRA script ${filename}.`);
  };

  const handleExportModelfile = () => {
    downloadFile('Modelfile.godx-llm', ollamaModelfile, 'text/plain');
    setLastExportNote('Exported Ollama Modelfile template (Modelfile.godx-llm).');
  };

  return (
    <div className="space-y-6">
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-white">
            Export v0.2 Dataset Splits, Frozen Benchmark &amp; QLoRA Notebook
          </h2>
          <p className="text-xs text-slate-400 mt-0.5 tabular-nums">
            Currently {auditedUniqueCount}/{auditReport.targetRecordCount} audited unique records (
            {auditReport.approvedCount} approved · {auditReport.pendingReviewCount} pending human
            review · {auditReport.splitCounts.overlapCount} split leaks ·{' '}
            {auditReport.heldOutLeakageCount} held-out leaks). Export cleanly to Google Drive /
            Colab Free T4 or Kaggle.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(['jsonl', 'json', 'csv', 'markdown'] as DatasetFormat[]).map((fmt) => (
            <button
              key={fmt}
              type="button"
              onClick={() => setSelectedFormat(fmt)}
              className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-medium uppercase cursor-pointer ${
                selectedFormat === fmt
                  ? 'bg-cyan-400/15 text-cyan-200 border border-cyan-400/35'
                  : 'bg-[#080c14] text-slate-400 hover:text-white border border-white/[0.07]'
              }`}
            >
              {fmt}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => handleExportSplit('train')}
            className="min-h-[44px] flex items-center justify-between px-4 py-3 rounded-xl bg-[#080c14] hover:bg-white/[0.05] border border-white/[0.08] text-xs text-white transition-colors cursor-pointer"
          >
            <span>Export Train Split ({splits.train.length} rows)</span>
            <Download className="w-4 h-4 text-cyan-400" />
          </button>
          <button
            type="button"
            onClick={() => handleExportSplit('validation')}
            className="min-h-[44px] flex items-center justify-between px-4 py-3 rounded-xl bg-[#080c14] hover:bg-white/[0.05] border border-white/[0.08] text-xs text-white transition-colors cursor-pointer"
          >
            <span>Export Validation Split ({splits.validation.length} rows)</span>
            <Download className="w-4 h-4 text-cyan-400" />
          </button>
          <button
            type="button"
            onClick={() => handleExportSplit('test')}
            className="min-h-[44px] flex items-center justify-between px-4 py-3 rounded-xl bg-[#080c14] hover:bg-white/[0.05] border border-white/[0.08] text-xs text-white transition-colors cursor-pointer"
          >
            <span>Export Held-Out Test Split ({splits.test.length} rows)</span>
            <Download className="w-4 h-4 text-cyan-400" />
          </button>
          <button
            type="button"
            onClick={() => handleExportSplit('all')}
            className="min-h-[44px] flex items-center justify-between px-4 py-3 rounded-xl bg-[#080c14] hover:bg-white/[0.05] border border-white/[0.08] text-xs text-white transition-colors cursor-pointer"
          >
            <span>Export Full Dataset + Metadata ({records.length} rows)</span>
            <Download className="w-4 h-4 text-cyan-400" />
          </button>
        </div>

        <div className="pt-3 border-t border-white/[0.06] flex flex-wrap gap-2.5">
          <button
            type="button"
            onClick={handleExportNotebook}
            className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 text-[#041017] transition-colors cursor-pointer"
          >
            <Download className="w-4 h-4" />
            <span>Download Qwen2.5-3B Colab Notebook (.ipynb)</span>
          </button>
          <button
            type="button"
            onClick={handleExportFrozenEval}
            className="min-h-[42px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-medium bg-white/[0.07] hover:bg-white/[0.12] text-white transition-colors cursor-pointer"
          >
            <Download className="w-4 h-4" />
            <span>Download Frozen Held-Out Suite (.jsonl)</span>
          </button>
          <button
            type="button"
            onClick={handleExportPython}
            className="min-h-[42px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-medium bg-white/[0.07] hover:bg-white/[0.12] text-white transition-colors cursor-pointer"
          >
            <Download className="w-4 h-4" />
            <span>Download PyTorch Script (.py)</span>
          </button>
          <button
            type="button"
            onClick={handleExportModelfile}
            className="min-h-[42px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-medium bg-white/[0.07] hover:bg-white/[0.12] text-white transition-colors cursor-pointer"
          >
            <Download className="w-4 h-4" />
            <span>Download Ollama Modelfile Template</span>
          </button>
        </div>

        {lastExportNote && (
          <p className="text-xs text-emerald-300" data-testid="export-status-note">
            {lastExportNote}
          </p>
        )}
      </section>

      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-2.5">
        <h3 className="text-sm font-semibold text-white">Future Laptop Ollama Modelfile Preview</h3>
        <pre className="rounded-xl bg-[#070a10] border border-white/[0.08] p-3 text-[11px] font-mono text-slate-300 overflow-x-auto">
          {ollamaModelfile}
        </pre>
      </section>
    </div>
  );
};
