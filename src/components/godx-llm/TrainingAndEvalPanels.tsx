import { apiFetch } from '../../shared/apiFetch';
import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Download,
  FlaskConical,
  Loader2,
  Play,
  Sliders,
  Terminal,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  OPEN_WEIGHT_MODEL_CATALOGUE,
  getModelCandidateById,
} from '../../godx-llm/modelCatalogue';
import {
  TRAINING_ENVIRONMENT_SPECS,
  V02_QLORA_NOTEBOOK_PATH,
  evaluateTrainingReadiness,
  generateColabNotebookObject,
  generateTrainingPythonScript,
  validateTrainingConfig,
} from '../../godx-llm/trainingLab';
import {
  HELD_OUT_EVAL_SUITE,
  buildInitialEmptyEvalReport,
  exportHeldOutBenchmarkJsonl,
  scoreImportedExternalEvalArtifact,
  verifyHeldOutIntegrity,
} from '../../godx-llm/evaluationEngine';
import { HOSTED_DEV_GEMINI_MODEL } from '../../godx-llm/runtimeProviders';
import type {
  DatasetQualityAuditReport,
  DatasetRecord,
  EvalRunReport,
  ModelRuntimeId,
  TrainingConfig,
  TrainingEnvironment,
  TrainingMethod,
} from '../../godx-llm/types';

function triggerDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export interface TrainingLabPanelProps {
  config: TrainingConfig;
  onConfigChange: (next: TrainingConfig) => void;
  onSelectBaseModel: (modelId: string) => void;
  records: DatasetRecord[];
  auditReport: DatasetQualityAuditReport;
}

export const TrainingLabPanel: React.FC<TrainingLabPanelProps> = ({
  config,
  onConfigChange,
  onSelectBaseModel,
  records,
  auditReport,
}) => {
  const [showScriptPreview, setShowScriptPreview] = useState(false);

  const selectedModel = getModelCandidateById(config.baseModelId);
  const validation = useMemo(() => validateTrainingConfig(config), [config]);
  const readiness = useMemo(
    () => evaluateTrainingReadiness(config, records, auditReport),
    [config, records, auditReport]
  );
  const envSpec = TRAINING_ENVIRONMENT_SPECS[config.environment];
  const pythonScript = useMemo(() => generateTrainingPythonScript(config), [config]);

  const handleDownloadNotebook = () => {
    const nb = generateColabNotebookObject(config);
    triggerDownload(
      `${config.runName || 'godx_llm_v02_qwen25_3b_qlora'}.ipynb`,
      JSON.stringify(nb, null, 2),
      'application/x-ipynb+json'
    );
  };

  const handleDownloadScript = () => {
    triggerDownload(`${config.runName || 'train_godx_qlora'}.py`, pythonScript, 'text/x-python');
  };

  const passCount = readiness.checks.filter((c) => c.status === 'pass').length;
  const failCount = readiness.checks.filter((c) => c.status === 'fail').length;

  return (
    <div className="space-y-6">
      {/* Honest Training Execution Status Banner */}
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-white">
              GOD-X Training Lab — Qwen2.5-3B QLoRA Readiness
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Prepares reproducible Hugging Face Transformers + PEFT + TRL + bitsandbytes configs
              for manual execution on Google Colab Free T4 or Kaggle. Never launches GPU training
              automatically and never enables billing.
            </p>
          </div>
          <span className="text-xs font-mono text-amber-300 whitespace-nowrap shrink-0">
            Status: NOT_STARTED · Manual Run Only
          </span>
        </div>

        <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-white/[0.06] text-xs">
          <div>
            <dt className="text-slate-500">Target Base Model</dt>
            <dd className="text-white font-medium mt-0.5">{selectedModel?.name ?? config.baseModelId}</dd>
          </div>
          <div>
            <dt className="text-slate-500">Dataset Snapshot</dt>
            <dd className="text-white font-mono tabular-nums mt-0.5">
              {config.datasetVersion} ({auditReport.approvedCount + auditReport.pendingReviewCount}/
              {auditReport.targetRecordCount})
            </dd>
          </div>
          <div>
            <dt className="text-slate-500">Token Length Fit</dt>
            <dd className="text-cyan-300 font-mono tabular-nums mt-0.5">
              avg ~{readiness.tokenStats.avgEstimatedTokens} · max ~
              {readiness.tokenStats.maxEstimatedTokens} tok
            </dd>
          </div>
          <div>
            <dt className="text-slate-500">GPU &amp; Checkpoints</dt>
            <dd className="text-amber-300 font-mono tabular-nums mt-0.5">
              0 Attached · 0 Runs · Loss N/A
            </dd>
          </div>
        </dl>
      </section>

      {/* 9-Point Training Readiness Checklist */}
      <section
        data-testid="training-readiness-checklist"
        className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ClipboardCheck className="w-4 h-4 text-cyan-400 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-white">
                9-Point External QLoRA Training Readiness Audit
              </h3>
              <p className="text-xs text-slate-400">
                Verifies licence, dataset format, tokenization, GPU memory, quantization,
                hyperparameters, checkpointing, validation loss, and export format.
              </p>
            </div>
          </div>
          <span
            data-testid="training-readiness-summary"
            className={`text-xs font-mono tabular-nums whitespace-nowrap shrink-0 ${
              failCount > 0 ? 'text-red-400' : 'text-emerald-400'
            }`}
          >
            {passCount}/{readiness.checks.length} PASS · {failCount} FAIL
          </span>
        </div>

        <div className="divide-y divide-white/[0.06]">
          {readiness.checks.map((check) => (
            <div
              key={check.category}
              className="py-2.5 flex flex-col sm:flex-row sm:items-start justify-between gap-2 text-xs"
            >
              <div className="flex items-start gap-2.5">
                {check.status === 'pass' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                ) : check.status === 'warning' ? (
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                ) : (
                  <XCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                )}
                <div>
                  <p className="font-medium text-white">{check.label}</p>
                  <p className="text-slate-400 mt-0.5 leading-relaxed">{check.detail}</p>
                </div>
              </div>
              <span
                className={`font-mono uppercase text-[11px] whitespace-nowrap shrink-0 ${
                  check.status === 'pass'
                    ? 'text-emerald-400'
                    : check.status === 'warning'
                      ? 'text-amber-300'
                      : 'text-red-400'
                }`}
              >
                {check.status === 'pass' ? 'PASS' : check.status === 'warning' ? 'REVIEW' : 'FAIL'}
              </span>
            </div>
          ))}
        </div>
      </section>

      {/* Hyperparameter & Hardware Configurator */}
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Sliders className="w-4 h-4 text-cyan-400" />
          <h3 className="text-sm font-semibold text-white">LoRA / QLoRA Configuration Builder</h3>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
          <div>
            <label htmlFor="train-base-model" className="block text-xs text-slate-400 mb-1">
              Base Model Candidate
            </label>
            <select
              id="train-base-model"
              value={config.baseModelId}
              onChange={(e) => onSelectBaseModel(e.target.value)}
              className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-white focus:outline-none focus:border-cyan-400/50"
            >
              {OPEN_WEIGHT_MODEL_CATALOGUE.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} ({m.parameterLabel} · {m.licence})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="train-env" className="block text-xs text-slate-400 mb-1">
              Target Training Environment
            </label>
            <select
              id="train-env"
              value={config.environment}
              onChange={(e) =>
                onConfigChange({ ...config, environment: e.target.value as TrainingEnvironment })
              }
              className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-white focus:outline-none focus:border-cyan-400/50"
            >
              {(Object.keys(TRAINING_ENVIRONMENT_SPECS) as TrainingEnvironment[]).map((envKey) => (
                <option key={envKey} value={envKey}>
                  {TRAINING_ENVIRONMENT_SPECS[envKey].label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="train-method" className="block text-xs text-slate-400 mb-1">
              Fine-Tuning Method
            </label>
            <select
              id="train-method"
              value={config.method}
              onChange={(e) => {
                const method = e.target.value as TrainingMethod;
                onConfigChange({
                  ...config,
                  method,
                  quantizationBits: method === 'qlora_4bit' ? 4 : 16,
                });
              }}
              className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-white focus:outline-none focus:border-cyan-400/50"
            >
              <option value="qlora_4bit">4-bit QLoRA (NF4 + PEFT — Recommended)</option>
              <option value="lora_16bit">16-bit LoRA (FP16 Base Weights)</option>
              <option value="full_finetune_blocked">Full Fine-Tune (Blocked on Free Tier)</option>
            </select>
          </div>

          <div>
            <label htmlFor="train-lora-r" className="block text-xs text-slate-400 mb-1">
              LoRA Rank (r)
            </label>
            <select
              id="train-lora-r"
              value={config.loraR}
              onChange={(e) => {
                const r = Number(e.target.value);
                onConfigChange({ ...config, loraR: r, loraAlpha: r * 2 });
              }}
              className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs font-mono text-white focus:outline-none focus:border-cyan-400/50"
            >
              {[8, 16, 32, 64].map((r) => (
                <option key={r} value={r}>
                  r = {r} (alpha = {r * 2})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="train-seq" className="block text-xs text-slate-400 mb-1">
              Max Sequence Length
            </label>
            <select
              id="train-seq"
              value={config.maxSeqLength}
              onChange={(e) =>
                onConfigChange({ ...config, maxSeqLength: Number(e.target.value) })
              }
              className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs font-mono text-white focus:outline-none focus:border-cyan-400/50"
            >
              {[512, 1024, 2048, 4096].map((len) => (
                <option key={len} value={len}>
                  {len} tokens
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="train-epochs" className="block text-xs text-slate-400 mb-1">
                Epochs
              </label>
              <input
                id="train-epochs"
                type="number"
                min={1}
                max={10}
                value={config.epochs}
                onChange={(e) =>
                  onConfigChange({ ...config, epochs: Math.max(1, Number(e.target.value) || 1) })
                }
                className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs font-mono text-white tabular-nums focus:outline-none focus:border-cyan-400/50"
              />
            </div>
            <div className="flex items-end">
              <label className="w-full min-h-[42px] flex items-center gap-2 px-2.5 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.gradientCheckpointing}
                  onChange={(e) =>
                    onConfigChange({ ...config, gradientCheckpointing: e.target.checked })
                  }
                  className="accent-cyan-400 w-4 h-4 shrink-0"
                />
                <span className="truncate">Grad Ckpt</span>
              </label>
            </div>
          </div>
        </div>

        {/* Live Hardware & Validation Feedback */}
        <div
          data-testid="training-config-validation"
          className={`rounded-xl p-3.5 text-xs border space-y-2 ${
            validation.valid
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
              : 'bg-red-500/10 border-red-500/30 text-red-200'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold">
              {validation.valid ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-red-400" />
              )}
              {validation.valid
                ? 'Training Configuration Validated for Manual External Free GPU'
                : 'Configuration Exceeds Safe Free-GPU Constraints'}
            </span>
            <span className="font-mono tabular-nums">
              Estimated VRAM: {validation.estimatedVramGb} GB / {validation.targetVramLimitGb} GB
            </span>
          </div>

          {validation.errors.length > 0 && (
            <ul className="list-disc pl-4 space-y-0.5 text-red-200">
              {validation.errors.map((err, idx) => (
                <li key={idx}>{err}</li>
              ))}
            </ul>
          )}

          {validation.warnings.length > 0 && (
            <ul className="list-disc pl-4 space-y-0.5 text-amber-200">
              {validation.warnings.map((w, idx) => (
                <li key={idx}>{w}</li>
              ))}
            </ul>
          )}

          <p className="text-slate-300/90 pt-1 border-t border-white/[0.08]">
            {envSpec.costModel} — {envSpec.quotaCaveat}
          </p>
        </div>

        {/* Artifact Export Controls */}
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={!validation.valid}
            onClick={handleDownloadNotebook}
            className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 disabled:bg-white/[0.08] disabled:text-slate-500 text-[#041017] transition-colors cursor-pointer disabled:cursor-not-allowed"
          >
            <Download className="w-4 h-4" />
            <span>Export Colab / Kaggle .ipynb</span>
          </button>

          <button
            type="button"
            disabled={!validation.valid}
            onClick={handleDownloadScript}
            className="min-h-[42px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-medium bg-white/[0.07] hover:bg-white/[0.12] disabled:opacity-40 text-white transition-colors cursor-pointer"
          >
            <Terminal className="w-4 h-4" />
            <span>Export Python .py Script</span>
          </button>

          <button
            type="button"
            onClick={() => setShowScriptPreview((v) => !v)}
            className="min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-medium text-slate-300 hover:text-white border border-white/[0.08] hover:border-white/[0.16] transition-colors cursor-pointer"
          >
            {showScriptPreview ? 'Hide Script Preview' : 'Preview Generated PyTorch Script'}
          </button>
        </div>

        {showScriptPreview && (
          <pre className="rounded-xl bg-[#070a10] border border-white/[0.08] p-3.5 text-[11px] font-mono text-slate-300 overflow-x-auto max-h-80">
            {pythonScript}
          </pre>
        )}

        <p className="text-[11px] text-slate-500">
          Committed v0.2 Qwen2.5-3B notebook:{' '}
          <span className="font-mono text-slate-300">{V02_QLORA_NOTEBOOK_PATH}</span> · v0.1 starter
          preserved at <span className="font-mono text-slate-400">notebooks/godx_llm_v01_qlora_colab.ipynb</span>
        </p>
      </section>
    </div>
  );
};

export interface EvaluationLabPanelProps {
  selectedBaseModelId: string;
  selectedProviderId: ModelRuntimeId;
  datasetRecords: DatasetRecord[];
  isSignedIn: boolean;
  emergencyStop: boolean;
  getAuthToken: () => Promise<string | null>;
  baseImportedReport?: EvalRunReport | null;
  fineTunedImportedReport?: EvalRunReport | null;
  onBaseImportedReportChange?: (report: EvalRunReport | null) => void;
  onFineTunedImportedReportChange?: (report: EvalRunReport | null) => void;
}

export const EvaluationLabPanel: React.FC<EvaluationLabPanelProps> = ({
  selectedBaseModelId,
  selectedProviderId,
  datasetRecords,
  isSignedIn,
  emergencyStop,
  getAuthToken,
  baseImportedReport: controlledBaseReport,
  fineTunedImportedReport: controlledFineTunedReport,
  onBaseImportedReportChange,
  onFineTunedImportedReportChange,
}) => {
  const [liveReport, setLiveReport] = useState<EvalRunReport | null>(null);
  const [localBaseImportedReport, setLocalBaseImportedReport] = useState<EvalRunReport | null>(
    null
  );
  const [localFineTunedImportedReport, setLocalFineTunedImportedReport] =
    useState<EvalRunReport | null>(null);
  const baseImportedReport =
    controlledBaseReport !== undefined ? controlledBaseReport : localBaseImportedReport;
  const fineTunedImportedReport =
    controlledFineTunedReport !== undefined
      ? controlledFineTunedReport
      : localFineTunedImportedReport;
  const setBaseImportedReport = onBaseImportedReportChange ?? setLocalBaseImportedReport;
  const setFineTunedImportedReport =
    onFineTunedImportedReportChange ?? setLocalFineTunedImportedReport;
  const [showImportForm, setShowImportForm] = useState(false);
  const [importSlot, setImportSlot] = useState<'base_model' | 'fine_tuned_model'>('base_model');
  const [importArtifactText, setImportArtifactText] = useState('');
  const [importStatusMsg, setImportStatusMsg] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const [running, setRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const selectedModel = getModelCandidateById(selectedBaseModelId);
  const heldOutCheck = useMemo(
    () => verifyHeldOutIntegrity(datasetRecords, HELD_OUT_EVAL_SUITE),
    [datasetRecords]
  );

  const baseReport = useMemo(
    () =>
      baseImportedReport ??
      buildInitialEmptyEvalReport({
        providerId: 'huggingface_colab_qlora',
        providerLabel: `Original Base (${selectedModel?.name ?? selectedBaseModelId})`,
        modelIdentifier: selectedModel?.huggingFaceId ?? selectedBaseModelId,
        isCustomTrainedGodxModel: false,
        visionSupported: selectedModel?.visionSupport ?? false,
      }),
    [baseImportedReport, selectedBaseModelId, selectedModel]
  );

  const fineTunedReport = useMemo(
    () =>
      fineTunedImportedReport ??
      buildInitialEmptyEvalReport({
        providerId: 'godx_custom_weights_future',
        providerLabel: 'Fine-Tuned GOD-X Model (When Available)',
        modelIdentifier: 'godx-llm-v02-qwen25-3b-qlora (not trained yet)',
        isCustomTrainedGodxModel: true,
        visionSupported: false,
      }),
    [fineTunedImportedReport]
  );

  const hostedProviderBaseline =
    liveReport ??
    buildInitialEmptyEvalReport({
      providerId: 'gemini_hosted_dev',
      providerLabel: `Configured Hosted Provider (${HOSTED_DEV_GEMINI_MODEL})`,
      modelIdentifier: HOSTED_DEV_GEMINI_MODEL,
      isCustomTrainedGodxModel: false,
      visionSupported: true,
    });

  const handleDownloadFrozenBenchmark = () => {
    const jsonl = exportHeldOutBenchmarkJsonl(HELD_OUT_EVAL_SUITE);
    triggerDownload('godx_held_out_eval_suite.jsonl', jsonl, 'application/json');
  };

  const handleScoreImportedArtifact = () => {
    const res = scoreImportedExternalEvalArtifact(importArtifactText, {
      slot: importSlot,
      datasetRecords,
    });
    if (!res.ok) {
      setImportStatusMsg({ ok: false, message: res.error });
      return;
    }
    if (importSlot === 'base_model') {
      setBaseImportedReport(res.report);
    } else {
      setFineTunedImportedReport(res.report);
    }
    setImportStatusMsg({
      ok: true,
      message: `Scored ${res.report.evaluatedItemsCount}/${res.report.totalBenchmarkItems} held-out responses for ${res.report.providerLabel} (${res.report.overallScorePercent}%).`,
    });
  };

  const handleRunLiveEval = async () => {
    setErrorMsg(null);
    if (emergencyStop) {
      setErrorMsg('Emergency Stop is active. Release it before running evaluations.');
      return;
    }
    if (!isSignedIn) {
      setErrorMsg(
        'Sign in with Google to run an authenticated live held-out evaluation against the configured hosted provider.'
      );
      return;
    }
    const token = await getAuthToken();
    if (!token) {
      setErrorMsg('Unable to obtain verified Firebase token. Sign in with Google again.');
      return;
    }

    setRunning(true);
    try {
      const res = await apiFetch('/api/godx-llm/evaluate/run', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          providerId: 'gemini_hosted_dev',
          selectedBaseModelId,
          emergencyStop,
          itemIds: HELD_OUT_EVAL_SUITE.map((i) => i.id),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || `Evaluation request failed (HTTP ${res.status}).`);
        return;
      }
      if (data.report) {
        setLiveReport(data.report as EvalRunReport);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error running held-out evaluation.');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-6">
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-white">
              Independent Model Evaluation Lab (Frozen Held-Out Suite)
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Preserves the frozen 10-dimension held-out benchmark ({HELD_OUT_EVAL_SUITE.length}{' '}
              unseen prompts). Never invents scores—compare Original Base vs. Fine-Tuned GOD-X
              model only after importing real Colab/Ollama outputs or running live hosted eval.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleDownloadFrozenBenchmark}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] text-white whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export Frozen Suite (.jsonl)</span>
            </button>
            <button
              type="button"
              onClick={() => setShowImportForm((v) => !v)}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] text-white whitespace-nowrap cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{showImportForm ? 'Hide Artifact Import' : 'Import External Eval JSON'}</span>
            </button>
            <button
              type="button"
              disabled={running}
              onClick={() => void handleRunLiveEval()}
              className="min-h-[40px] inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 disabled:opacity-50 text-[#041017] transition-colors whitespace-nowrap cursor-pointer"
            >
              {running ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              <span>{running ? 'Running Held-Out Suite…' : 'Run Live Hosted Eval'}</span>
            </button>
          </div>
        </div>

        {/* Optional Import External Eval Artifact Panel (Colab/Ollama Real Outputs Only) */}
        {showImportForm && (
          <div
            data-testid="eval-import-panel"
            className="rounded-xl bg-[#080c14] border border-white/[0.08] p-3.5 space-y-3"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <p className="text-xs font-medium text-white">
                Import Real External Evaluation Output (from Colab Cell 7 or Ollama)
              </p>
              <div className="flex items-center gap-2 text-xs">
                <label htmlFor="eval-import-slot" className="text-slate-400">
                  Target Slot:
                </label>
                <select
                  id="eval-import-slot"
                  value={importSlot}
                  onChange={(e) =>
                    setImportSlot(e.target.value as 'base_model' | 'fine_tuned_model')
                  }
                  className="min-h-[36px] px-2.5 py-1 rounded-lg bg-[#0d121b] border border-white/[0.12] text-white text-xs"
                >
                  <option value="base_model">Original Base Model</option>
                  <option value="fine_tuned_model">Fine-Tuned GOD-X Model</option>
                </select>
              </div>
            </div>
            <label htmlFor="eval-import-json" className="sr-only">
              Paste real JSON evaluation artifact from Colab or Ollama
            </label>
            <textarea
              id="eval-import-json"
              rows={4}
              value={importArtifactText}
              onChange={(e) => setImportArtifactText(e.target.value)}
              placeholder='Paste godx_eval_base.json or godx_eval_finetuned.json: {"modelIdentifier":"Qwen/Qwen2.5-3B-Instruct","responses":[{"itemId":"eval_gen_01","response":"..."}]}'
              className="w-full rounded-xl bg-[#0d121b] border border-white/[0.1] p-2.5 text-[16px] sm:text-xs font-mono text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-cyan-400/50"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={handleScoreImportedArtifact}
                className="min-h-[38px] px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 text-[#041017] cursor-pointer"
              >
                Score Imported Responses
              </button>
              <span className="text-[11px] text-slate-500">
                Missing benchmark items stay Not Evaluated—scores are never extrapolated.
              </span>
            </div>
            {importStatusMsg && (
              <p
                data-testid="eval-import-status"
                className={`text-xs ${importStatusMsg.ok ? 'text-emerald-300' : 'text-red-300'}`}
              >
                {importStatusMsg.message}
              </p>
            )}
          </div>
        )}

        {/* Held-out Integrity & Provider Comparison Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-3 border-t border-white/[0.06]">
          <div className="p-3.5 rounded-xl bg-[#080c14] border border-white/[0.06] space-y-1">
            <p className="text-xs text-slate-400">Original Base Model</p>
            <p className="text-sm font-semibold text-white">
              {selectedModel?.name ?? selectedBaseModelId}
            </p>
            <p
              data-testid="eval-base-score"
              className="text-xs font-mono text-amber-300 tabular-nums"
            >
              {baseReport.overallScorePercent === null
                ? 'Score: Not Evaluated (Import Colab / Ollama output)'
                : `Score: ${baseReport.overallScorePercent}% (${baseReport.evaluatedItemsCount}/${baseReport.totalBenchmarkItems})`}
            </p>
          </div>

          <div className="p-3.5 rounded-xl bg-[#080c14] border border-white/[0.06] space-y-1">
            <p className="text-xs text-slate-400">Fine-Tuned GOD-X Model</p>
            <p className="text-sm font-semibold text-white">GOD-X QLoRA Adapter (When Available)</p>
            <p
              data-testid="eval-finetuned-score"
              className="text-xs font-mono text-slate-400 tabular-nums"
            >
              {fineTunedReport.overallScorePercent === null
                ? 'Score: Not Trained Yet (0 GPU runs completed)'
                : `Score: ${fineTunedReport.overallScorePercent}% (${fineTunedReport.evaluatedItemsCount}/${fineTunedReport.totalBenchmarkItems})`}
            </p>
          </div>

          <div className="p-3.5 rounded-xl bg-[#080c14] border border-white/[0.06] space-y-1">
            <p className="text-xs text-slate-400">Configured Hosted Provider</p>
            <p className="text-sm font-semibold text-white">{HOSTED_DEV_GEMINI_MODEL}</p>
            <p
              data-testid="eval-hosted-score"
              className="text-xs font-mono text-cyan-300 tabular-nums"
            >
              {hostedProviderBaseline.overallScorePercent === null
                ? 'Score: Not Evaluated Yet'
                : `Score: ${hostedProviderBaseline.overallScorePercent}% (${hostedProviderBaseline.evaluatedItemsCount}/${hostedProviderBaseline.totalBenchmarkItems})`}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
          <span data-testid="eval-leakage-audit">
            Held-out Leakage Audit ({datasetRecords.length} dataset rows checked):{' '}
            <strong className={heldOutCheck.heldOutClean ? 'text-emerald-400' : 'text-red-400'}>
              {heldOutCheck.heldOutClean
                ? 'CLEAN (0 training prompts in frozen eval suite)'
                : `${heldOutCheck.leakageIds.length} overlap(s) detected`}
            </strong>
          </span>
          <span className="font-mono text-slate-500">Active runtime: {selectedProviderId}</span>
        </div>

        {errorMsg && (
          <div
            data-testid="eval-error-banner"
            className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3 text-xs text-amber-200 flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
            <span>{errorMsg}</span>
          </div>
        )}
      </section>

      {/* 10-Dimension Comparison Matrix */}
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-3">
        <div className="flex items-center gap-2">
          <FlaskConical className="w-4 h-4 text-cyan-400" />
          <h3 className="text-sm font-semibold text-white">
            10-Dimension Baseline Comparison Matrix (Original Base vs. Fine-Tuned vs. Hosted)
          </h3>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse min-w-[560px]">
            <thead>
              <tr className="border-b border-white/[0.08] text-slate-400">
                <th className="py-2.5 pr-3 font-medium">Dimension</th>
                <th className="py-2.5 px-3 font-medium text-right">Original Base</th>
                <th className="py-2.5 px-3 font-medium text-right">Fine-Tuned GOD-X</th>
                <th className="py-2.5 pl-3 font-medium text-right">Hosted ({HOSTED_DEV_GEMINI_MODEL})</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {hostedProviderBaseline.dimensions.map((dim, idx) => {
                const baseDim = baseReport.dimensions[idx];
                const customDim = fineTunedReport.dimensions[idx];
                return (
                  <tr key={dim.dimension} className="hover:bg-white/[0.02]">
                    <td className="py-2.5 pr-3">
                      <p className="font-medium text-white">{dim.label}</p>
                      <p className="text-[11px] text-slate-500">{dim.notes}</p>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-400">
                      {baseDim?.status === 'unsupported_by_model' ? (
                        'N/A (Text-only)'
                      ) : baseDim?.scorePercent === null ? (
                        'Not Evaluated'
                      ) : (
                        <span className="text-amber-300 font-semibold">{baseDim.scorePercent}%</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500">
                      {customDim?.scorePercent === null ? (
                        'Not Trained'
                      ) : (
                        <span className="text-emerald-400 font-semibold">
                          {customDim.scorePercent}%
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 pl-3 text-right font-mono tabular-nums">
                      {dim.scorePercent === null ? (
                        <span className="text-slate-400">Not Evaluated</span>
                      ) : (
                        <span className="text-cyan-300 font-semibold">{dim.scorePercent}%</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
