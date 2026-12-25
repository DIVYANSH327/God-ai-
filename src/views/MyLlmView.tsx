import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  BrainCircuit,
  Cpu,
  Database,
  Download,
  FlaskConical,
  GitBranch,
  Layers,
  Shield,
  Sliders,
  Smartphone,
} from 'lucide-react';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import {
  GODX_THREE_LAYER_ARCHITECTURE,
  OPEN_WEIGHT_MODEL_CATALOGUE,
  getModelCandidateById,
} from '../godx-llm/modelCatalogue';
import {
  buildRuntimeProviderDescriptors,
  selectRuntimeProvider,
} from '../godx-llm/runtimeProviders';
import {
  GODX_V02_COMBINED_DATASET,
  GODX_V02_DATASET_TARGET,
} from '../godx-llm/v02CyberDataset';
import { auditDatasetQuality } from '../godx-llm/dataFactory';
import { INITIAL_GODX_KNOWLEDGE_DOCS } from '../godx-llm/knowledgeRetrieval';
import { createDefaultTrainingConfig } from '../godx-llm/trainingLab';
import { HELD_OUT_EVAL_SUITE } from '../godx-llm/evaluationEngine';
import type {
  DatasetRecord,
  EvalRunReport,
  KnowledgeDocument,
  ModelRuntimeId,
  TrainingConfig,
} from '../godx-llm/types';
import { ModelCataloguePanel } from '../components/godx-llm/ModelCataloguePanel';
import { DatasetFactoryPanel } from '../components/godx-llm/DatasetFactoryPanel';
import {
  EvaluationLabPanel,
  TrainingLabPanel,
} from '../components/godx-llm/TrainingAndEvalPanels';
import {
  CyberAgentPanel,
  ExportPanel,
  ModelVersionsPanel,
} from '../components/godx-llm/CyberAgentAndExportPanels';

type MyLlmTabId =
  | 'overview'
  | 'catalogue'
  | 'dataset'
  | 'training'
  | 'evaluation'
  | 'cyber_agent'
  | 'versions'
  | 'export';

const MY_LLM_TABS: ReadonlyArray<{
  id: MyLlmTabId;
  label: string;
  fullLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'overview', label: 'Overview', fullLabel: 'Model Overview', icon: Layers },
  { id: 'catalogue', label: 'Catalogue', fullLabel: 'Model Catalogue', icon: Cpu },
  { id: 'dataset', label: 'Dataset Factory', fullLabel: 'Dataset Factory', icon: Database },
  { id: 'training', label: 'Training Lab', fullLabel: 'Training Lab', icon: Sliders },
  { id: 'evaluation', label: 'Evaluation Lab', fullLabel: 'Evaluation Lab', icon: FlaskConical },
  { id: 'cyber_agent', label: 'Cyber Agent', fullLabel: 'Cybersecurity Agent', icon: Shield },
  { id: 'versions', label: 'Versions', fullLabel: 'Model Versions', icon: GitBranch },
  { id: 'export', label: 'Export', fullLabel: 'Export', icon: Download },
];

export const MyLlmView: React.FC = () => {
  const { firebaseUser, profile } = useGodWorkspace();

  const [activeTab, setActiveTab] = useState<MyLlmTabId>('overview');
  const [selectedBaseModelId, setSelectedBaseModelId] = useState<string>('qwen2.5-3b-instruct');
  const [selectedProviderId, setSelectedProviderId] =
    useState<ModelRuntimeId>('gemini_hosted_dev');
  const [datasetRecords, setDatasetRecords] = useState<DatasetRecord[]>(() => [
    ...GODX_V02_COMBINED_DATASET,
  ]);
  const [splitSeed, setSplitSeed] = useState<number>(202601);
  const [knowledgeDocs, setKnowledgeDocs] = useState<KnowledgeDocument[]>(() => [
    ...INITIAL_GODX_KNOWLEDGE_DOCS,
  ]);
  const [trainingConfig, setTrainingConfig] = useState<TrainingConfig>(() =>
    createDefaultTrainingConfig('qwen2.5-3b-instruct')
  );
  // Operator human review starts at 0/1000 and only increments upon explicit user review/edit actions.
  const [humanReviewedIds, setHumanReviewedIds] = useState<Set<string>>(() => new Set());
  const [baseImportedReport, setBaseImportedReport] = useState<EvalRunReport | null>(null);
  const [fineTunedImportedReport, setFineTunedImportedReport] = useState<EvalRunReport | null>(
    null
  );
  const [backendGeminiConfigured, setBackendGeminiConfigured] = useState<boolean>(false);

  useEffect(() => {
    let mounted = true;
    if (!firebaseUser) {
      setBackendGeminiConfigured(false);
      return () => {
        mounted = false;
      };
    }

    void firebaseUser
      .getIdToken()
      .then((idToken) =>
        fetch('/api/godx-llm/overview', {
          headers: { Authorization: `Bearer ${idToken}` },
        })
      )
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!mounted || !data || !Array.isArray(data.providers)) return;
        const gemini = data.providers.find(
          (p: { id: string; availableNow?: boolean }) => p.id === 'gemini_hosted_dev'
        );
        if (gemini) setBackendGeminiConfigured(Boolean(gemini.availableNow));
      })
      .catch(() => {
        // Keep local serverInfo fallback gracefully.
      });

    return () => {
      mounted = false;
    };
  }, [firebaseUser]);

  const handleSelectBaseModel = useCallback((modelId: string) => {
    setSelectedBaseModelId(modelId);
    setTrainingConfig((prev) => {
      const defaultsForModel = createDefaultTrainingConfig(modelId);
      return {
        ...prev,
        baseModelId: modelId,
        runName: defaultsForModel.runName,
        outputDir: defaultsForModel.outputDir,
        perDeviceBatchSize: defaultsForModel.perDeviceBatchSize,
        gradientAccumulationSteps: defaultsForModel.gradientAccumulationSteps,
      };
    });
  }, []);

  const getAuthToken = useCallback(async () => {
    if (!firebaseUser) return null;
    try {
      return await firebaseUser.getIdToken();
    } catch {
      return null;
    }
  }, [firebaseUser]);

  const handleReviewRecordStatus = useCallback(
    (recordId: string, nextStatus: 'approved' | 'rejected') => {
      setDatasetRecords((prev) =>
        prev.map((rec) => (rec.id === recordId ? { ...rec, validationStatus: nextStatus } : rec))
      );
      setHumanReviewedIds((prev) => {
        const next = new Set(prev);
        next.add(recordId);
        return next;
      });
    },
    []
  );

  const handleEditRecord = useCallback((updatedRecord: DatasetRecord) => {
    setDatasetRecords((prev) =>
      prev.map((rec) =>
        rec.id === updatedRecord.id
          ? { ...updatedRecord, validationStatus: 'approved' }
          : rec
      )
    );
    setHumanReviewedIds((prev) => {
      const next = new Set(prev);
      next.add(updatedRecord.id);
      return next;
    });
  }, []);

  const datasetAudit = useMemo(
    () =>
      auditDatasetQuality(datasetRecords, {
        seed: splitSeed,
        targetRecordCount: GODX_V02_DATASET_TARGET,
        humanReviewedIds,
      }),
    [datasetRecords, splitSeed, humanReviewedIds]
  );

  const providers = useMemo(
    () =>
      buildRuntimeProviderDescriptors({
        geminiConfigured: backendGeminiConfigured,
        ollamaEnrolledNodes: 0,
        customWeightsAvailable: false,
      }),
    [backendGeminiConfigured]
  );

  const runtimeSelection = useMemo(
    () =>
      selectRuntimeProvider({
        providerId: selectedProviderId,
        baseModelId: selectedBaseModelId,
        geminiConfigured: backendGeminiConfigured,
        ollamaEnrolledNodes: 0,
        customWeightsAvailable: false,
      }),
    [selectedProviderId, selectedBaseModelId, backendGeminiConfigured]
  );

  const selectedModel = getModelCandidateById(selectedBaseModelId);
  const auditedUniqueCount = datasetAudit.approvedCount + datasetAudit.pendingReviewCount;
  const hasRealBaseVsFinetunedEval = Boolean(
    baseImportedReport &&
      baseImportedReport.evaluatedItemsCount > 0 &&
      fineTunedImportedReport &&
      fineTunedImportedReport.evaluatedItemsCount > 0
  );
  const targetPct = Math.min(
    100,
    Math.round((auditedUniqueCount / Math.max(1, datasetAudit.targetRecordCount)) * 1000) / 10
  );

  return (
    <div className="max-w-6xl mx-auto space-y-6 pb-12" data-testid="my-llm-view">
      {/* Top Header */}
      <header className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <BrainCircuit className="w-6 h-6 text-cyan-400 shrink-0" />
            <h1 className="text-xl sm:text-3xl font-semibold tracking-tight text-white">
              MY LLM — <span className="whitespace-nowrap">GOD-X</span> LLM v0.2 Prep
            </h1>
          </div>
          <span className="text-xs font-mono text-slate-400 tabular-nums">
            v0.2 In Preparation · {auditedUniqueCount}/{datasetAudit.targetRecordCount} Audited ·{' '}
            {datasetAudit.humanReviewedCount} Human Reviewed · 0 GPU Runs
          </span>
        </div>
        <p className="text-sm text-slate-400 max-w-3xl">
          Phone-first foundation for building your own independently curated, QLoRA-fine-tuned,
          evaluated AI model—completing the 1,000-record defensive cybersecurity corpus, human
          review queue, and Qwen2.5-3B-Instruct external Colab readiness.
        </p>
      </header>

      {/* Single-Row Scrollable Tab Navigation (iPhone-First, Zero Horizontal Page Overflow) */}
      <div
        role="tablist"
        aria-label="MY LLM sections"
        data-testid="my-llm-tabs"
        className="flex items-center gap-1.5 overflow-x-auto pb-1 border-b border-white/[0.07]"
      >
        {MY_LLM_TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-label={tab.fullLabel}
              aria-selected={isActive}
              onClick={() => setActiveTab(tab.id)}
              className={`min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                isActive
                  ? 'bg-cyan-400/15 text-cyan-200 border border-cyan-400/35'
                  : 'text-slate-400 hover:text-white hover:bg-white/[0.05] border border-transparent'
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 1: Model Overview */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          {/* Top KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 space-y-1">
              <p className="text-xs text-slate-400">Active Target Base</p>
              <p className="text-base font-semibold text-white truncate">
                {selectedModel?.name ?? selectedBaseModelId}
              </p>
              <p className="text-xs text-slate-500 tabular-nums">
                {selectedModel?.parameterLabel} · {selectedModel?.licence} · Colab T4 Fit
              </p>
            </div>
            <div className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 space-y-1">
              <p className="text-xs text-slate-400">v0.2 Dataset Expansion</p>
              <p
                data-testid="overview-dataset-progress"
                className="text-base font-semibold text-white font-mono tabular-nums"
              >
                {auditedUniqueCount} / {datasetAudit.targetRecordCount} ({targetPct}%)
              </p>
              <p
                className={`text-xs tabular-nums ${
                  datasetAudit.humanReviewSatisfied ? 'text-emerald-400' : 'text-amber-300/90'
                }`}
              >
                {datasetAudit.targetAchieved
                  ? `${datasetAudit.humanReviewedCount} human-reviewed · ${datasetAudit.pendingReviewCount} pending`
                  : 'Target 1,000 not yet achieved · 24 seed preserved'}
              </p>
            </div>
            <div className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 space-y-1">
              <p className="text-xs text-slate-400">Actual Training Status</p>
              <p className="text-base font-semibold text-amber-300">Not Started (Manual Only)</p>
              <p className="text-xs text-slate-500">0 Custom Weights · Qwen2.5-3B Notebook Ready</p>
            </div>
            <div className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 space-y-1">
              <p className="text-xs text-slate-400">Held-Out Benchmark</p>
              <p className="text-base font-semibold text-white font-mono tabular-nums">
                {HELD_OUT_EVAL_SUITE.length} Frozen Tests
              </p>
              <p className="text-xs text-slate-500 tabular-nums">
                {datasetAudit.heldOutLeakageCount} Leaks · Zero Fabricated Scores
              </p>
            </div>
          </div>

          {/* Three Independent Architectural Layers */}
          <section className="space-y-3">
            <h2 className="text-base font-semibold text-white">
              Three Independent Layers (Platform vs. LLM vs. Runtime)
            </h2>
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              {GODX_THREE_LAYER_ARCHITECTURE.map((layer) => (
                <article
                  key={layer.id}
                  className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 flex flex-col justify-between gap-4"
                >
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-mono text-cyan-300 whitespace-nowrap shrink-0">
                        Layer {layer.code}
                      </span>
                      <span className="text-slate-400 truncate text-right">{layer.currentStatus}</span>
                    </div>
                    <h3 className="text-sm font-semibold text-white">{layer.name}</h3>
                    <p className="text-xs text-slate-400 leading-relaxed">{layer.tagline}</p>
                    <ul className="space-y-1.5 pt-2 border-t border-white/[0.06] text-xs text-slate-300">
                      {layer.responsibilities.map((resp) => (
                        <li key={resp} className="leading-relaxed">
                          • {resp}
                        </li>
                      ))}
                    </ul>
                  </div>
                  <p className="text-[11px] text-slate-500 pt-2 border-t border-white/[0.06]">
                    {layer.honestyBoundary}
                  </p>
                </article>
              ))}
            </div>
          </section>

          {/* Layer C Runtime Provider Switcher */}
          <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-white">
                  GOD-X Model Runtime Provider Abstraction (Layer C)
                </h2>
                <p className="text-xs text-slate-400">
                  Switch inference &amp; execution targets cleanly without coupling your platform to
                  a single vendor. Third-party hosted models are never labeled as custom GOD-X weights.
                </p>
              </div>
              <span className="text-xs font-mono text-cyan-300 whitespace-nowrap shrink-0">
                {runtimeSelection.provider.statusLabel}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {providers.map((prov) => {
                const active = prov.id === selectedProviderId;
                return (
                  <button
                    key={prov.id}
                    type="button"
                    onClick={() => setSelectedProviderId(prov.id)}
                    aria-pressed={active}
                    className={`text-left rounded-xl p-3.5 border transition-colors space-y-1.5 cursor-pointer ${
                      active
                        ? 'bg-cyan-400/10 border-cyan-400/45'
                        : 'bg-[#080c14] border-white/[0.07] hover:border-white/[0.16]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-white">{prov.name}</span>
                    </div>
                    <p className="text-[11px] text-cyan-300/90">{prov.statusLabel}</p>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      {prov.honestyDisclosure}
                    </p>
                  </button>
                );
              })}
            </div>

            <div className="rounded-xl bg-[#080c14] border border-white/[0.06] p-3.5 text-xs space-y-1">
              <p className="text-slate-200 font-medium">{runtimeSelection.executionNotice}</p>
              <p className="text-slate-400">
                Base Compatibility ({runtimeSelection.baseModelName}):{' '}
                {runtimeSelection.compatibilityNote}
              </p>
            </div>
          </section>

          {/* Phone-First Free-Tier Workflow & Cost Guardrails */}
          <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-3">
            <div className="flex items-center gap-2">
              <Smartphone className="w-4 h-4 text-cyan-400" />
              <h2 className="text-sm font-semibold text-white">
                iPhone-First Free-Tier Workflow &amp; Cost Safeguards
              </h2>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs text-slate-400 leading-relaxed">
              <div className="space-y-1.5">
                <p className="text-slate-200 font-medium">Included Free-First Stack (Zero Paid Provisioning)</p>
                <p>
                  Audit datasets, inspect quality checks, verify QLoRA readiness, and export splits
                  from your iPhone in GOD-X. Run Qwen2.5-3B QLoRA training manually on Google Colab
                  Free (T4 15 GB) or Kaggle Free Notebooks using PyTorch, Transformers, PEFT, and
                  TRL. Move to local Ollama inference once you purchase a laptop.
                </p>
              </div>
              <div className="space-y-1.5">
                <p className="text-slate-200 font-medium">Free Quotas vs. Paid Upgrades (Approval Required)</p>
                <p>
                  Free Colab/Kaggle GPUs and free Gemini API tiers have dynamic daily/weekly quotas
                  and idle timeouts—not guaranteed uptime. GOD-X never launches GPU training
                  automatically, enables billing, or provisions paid infrastructure without your
                  explicit approval.
                </p>
              </div>
            </div>
            <div className="pt-2 border-t border-white/[0.06] flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setActiveTab('dataset')}
                className="min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 text-[#041017] cursor-pointer"
              >
                Inspect v0.2 Dataset &amp; Review Queue ({auditedUniqueCount}/
                {datasetAudit.targetRecordCount})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('training')}
                className="min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] text-white cursor-pointer"
              >
                Check Qwen2.5-3B Training Readiness
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('catalogue')}
                className="min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] text-white cursor-pointer"
              >
                Explore {OPEN_WEIGHT_MODEL_CATALOGUE.length} Open-Weight Models
              </button>
            </div>
          </section>
        </div>
      )}

      {/* Tab 2: Model Catalogue */}
      {activeTab === 'catalogue' && (
        <ModelCataloguePanel
          selectedBaseModelId={selectedBaseModelId}
          onSelectBaseModel={handleSelectBaseModel}
        />
      )}

      {/* Tab 3: Dataset Factory & Knowledge Retrieval */}
      {activeTab === 'dataset' && (
        <DatasetFactoryPanel
          records={datasetRecords}
          onRecordsChange={setDatasetRecords}
          splitSeed={splitSeed}
          onSplitSeedChange={setSplitSeed}
          auditReport={datasetAudit}
          humanReviewedIds={humanReviewedIds}
          onReviewRecordStatus={handleReviewRecordStatus}
          onEditRecord={handleEditRecord}
          knowledgeDocs={knowledgeDocs}
          onAddKnowledgeDoc={(doc) => setKnowledgeDocs((prev) => [doc, ...prev])}
        />
      )}

      {/* Tab 4: Training Lab */}
      {activeTab === 'training' && (
        <TrainingLabPanel
          config={trainingConfig}
          onConfigChange={setTrainingConfig}
          onSelectBaseModel={handleSelectBaseModel}
          records={datasetRecords}
          auditReport={datasetAudit}
        />
      )}

      {/* Tab 5: Evaluation Lab */}
      {activeTab === 'evaluation' && (
        <EvaluationLabPanel
          selectedBaseModelId={selectedBaseModelId}
          selectedProviderId={selectedProviderId}
          datasetRecords={datasetRecords}
          isSignedIn={Boolean(firebaseUser)}
          emergencyStop={profile.emergencyStop}
          getAuthToken={getAuthToken}
          baseImportedReport={baseImportedReport}
          fineTunedImportedReport={fineTunedImportedReport}
          onBaseImportedReportChange={setBaseImportedReport}
          onFineTunedImportedReportChange={setFineTunedImportedReport}
        />
      )}

      {/* Tab 6: Cybersecurity Specialist Agent */}
      {activeTab === 'cyber_agent' && (
        <CyberAgentPanel
          selectedBaseModelId={selectedBaseModelId}
          selectedProviderId={selectedProviderId}
          isSignedIn={Boolean(firebaseUser)}
          emergencyStop={profile.emergencyStop}
          getAuthToken={getAuthToken}
        />
      )}

      {/* Tab 7: Model Versions */}
      {activeTab === 'versions' && (
        <ModelVersionsPanel
          auditReport={datasetAudit}
          realBaseVsFinetunedEvalExists={hasRealBaseVsFinetunedEval}
        />
      )}

      {/* Tab 8: Export */}
      {activeTab === 'export' && (
        <ExportPanel
          records={datasetRecords}
          splitSeed={splitSeed}
          trainingConfig={trainingConfig}
          auditReport={datasetAudit}
        />
      )}

      {/* Subtle Knowledge Layer Reminder Footer */}
      <div className="pt-2 flex items-center gap-2 text-[11px] text-slate-500">
        <BookOpen className="w-3.5 h-3.5 shrink-0" />
        <span>
          Knowledge Retrieval documents ({knowledgeDocs.length}) stay strictly separated from
          future trained GOD-X model weights.
        </span>
      </div>
    </div>
  );
};
