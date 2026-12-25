import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Camera,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Layers,
  Play,
  RefreshCw,
  ScanEye,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { LiveCameraVisionPanel } from '../components/LiveCameraVisionPanel';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import {
  ALL_QUESTION_CATEGORIES,
  QUESTION_CATEGORY_LABELS,
  type BenchmarkEvaluationRun,
  type ErrorCategory,
  type EvaluationProviderKind,
  type GeneratedDatasetBundle,
  type SceneDensity,
  type SceneDifficultyMode,
  type WarehouseSceneMetadata,
} from '../visionbench/types';

type DashboardTab = 'live_camera' | 'factory' | 'evaluation' | 'errors' | 'overview' | 'export';

interface AdapterInfo {
  id: string;
  name: string;
  modelId: string;
  providerKind: EvaluationProviderKind;
  isSimulated: boolean;
  available: boolean;
  description: string;
  setupHint?: string;
}

interface ExperimentHistorySummary {
  runId: string;
  createdAt: string;
  baseSeed: number;
  sceneCount: number;
  adapterId: string;
  adapterName: string;
  modelId: string;
  providerKind: EvaluationProviderKind;
  isSimulated: boolean;
  evaluatedResponses: number;
  correctCount: number;
  overallAccuracy: number;
  errorRate: number;
  invalidResponseCount: number;
}

interface DemoStepItem {
  stepNumber: number;
  title: string;
  provenanceTag: 'GENERATED' | 'VERIFIED' | 'EVALUATED_REAL_AI' | 'SIMULATED_OFFLINE' | 'EXPORTED';
  detail: string;
}

const ERROR_FILTER_OPTIONS: Array<{ id: 'all' | Exclude<ErrorCategory, 'none'>; label: string }> = [
  { id: 'all', label: 'All Errors' },
  { id: 'wrong_count', label: 'Wrong Count' },
  { id: 'distance_estimation_error', label: 'Distance Drift' },
  { id: 'missed_object', label: 'Missed Object' },
  { id: 'incorrect_spatial_relation', label: 'Spatial Relation' },
  { id: 'missed_obstacle', label: 'Missed Obstacle' },
  { id: 'hallucinated_object', label: 'Hallucinated ID' },
  { id: 'invalid_response', label: 'Invalid Response' },
];

const TABS: Array<{ id: DashboardTab; label: string }> = [
  { id: 'live_camera', label: 'Live Camera Vision AI' },
  { id: 'factory', label: 'Scene Factory & Oracle' },
  { id: 'evaluation', label: 'Model Evaluation' },
  { id: 'errors', label: 'Error Analysis' },
  { id: 'overview', label: 'Benchmark Demo' },
  { id: 'export', label: 'Export & Reproducibility' },
];

function buildSceneImageUrl(scene: WarehouseSceneMetadata): string {
  const params = new URLSearchParams({
    seed: String(scene.seed),
    sceneIndex: String(scene.sceneIndex),
    difficulty: scene.difficulty,
    density: scene.density ?? 'standard',
  });
  return `/api/visionbench/scenes/${encodeURIComponent(scene.sceneId)}/image.png?${params.toString()}`;
}

const AuthenticatedSceneImage: React.FC<{
  scene: WarehouseSceneMetadata;
  getIdToken: () => Promise<string | null>;
  alt: string;
  className?: string;
}> = ({ scene, getIdToken, alt, className }) => {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const url = buildSceneImageUrl(scene);

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;
    (async () => {
      const token = await getIdToken();
      if (!active || !token) return;
      try {
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!active || !res.ok) return;
        const blob = await res.blob();
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      } catch {
        // Ignore transient image load errors
      }
    })();
    return () => {
      active = false;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [url, getIdToken]);

  if (!objectUrl) {
    return (
      <div
        className={`${className ?? 'w-full rounded-lg border border-white/[0.08]'} aspect-[4/3] bg-[#0b0f18] flex items-center justify-center text-xs font-mono text-slate-500`}
      >
        Loading scene {scene.sceneId}…
      </div>
    );
  }

  return <img src={objectUrl} alt={alt} className={className} />;
};

export const VisionBenchView: React.FC = () => {
  const { firebaseUser, signInWithGoogle } = useGodWorkspace();
  const [activeTab, setActiveTab] = useState<DashboardTab>('live_camera');
  const [baseSeedInput, setBaseSeedInput] = useState<string>('20261206');
  const [sceneCountInput, setSceneCountInput] = useState<number>(24);
  const [difficultyModeInput, setDifficultyModeInput] = useState<SceneDifficultyMode>('mixed');
  const [densityInput, setDensityInput] = useState<SceneDensity>('standard');
  const [selectedAdapterId, setSelectedAdapterId] = useState<string>('offline-test-harness');
  const [maxQuestionsInput, setMaxQuestionsInput] = useState<number>(300);

  const [adapters, setAdapters] = useState<AdapterInfo[]>([]);
  const [dataset, setDataset] = useState<GeneratedDatasetBundle | null>(null);
  const [evaluation, setEvaluation] = useState<BenchmarkEvaluationRun | null>(null);
  const [history, setHistory] = useState<ExperimentHistorySummary[]>([]);
  const [demoSteps, setDemoSteps] = useState<DemoStepItem[]>([]);

  const [selectedSceneId, setSelectedSceneId] = useState<string>('vb-scene-001');
  const [showOverlay, setShowOverlay] = useState<boolean>(false);
  const [errorFilter, setErrorFilter] = useState<'all' | Exclude<ErrorCategory, 'none'>>('all');

  const [loadingInit, setLoadingInit] = useState<boolean>(true);
  const [runningGenerate, setRunningGenerate] = useState<boolean>(false);
  const [runningEval, setRunningEval] = useState<boolean>(false);
  const [runningDemo, setRunningDemo] = useState<boolean>(false);
  const [exportBusy, setExportBusy] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<boolean>(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const getIdToken = useCallback(async (): Promise<string | null> => {
    if (!firebaseUser) return null;
    try {
      return await firebaseUser.getIdToken();
    } catch {
      return null;
    }
  }, [firebaseUser]);

  const requireAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const token = await getIdToken();
    if (!token) {
      throw new Error('Sign in with Google to run VisionBench compute and model evaluation.');
    }
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
  }, [getIdToken]);

  const loadStatusAndDataset = useCallback(async () => {
    setLoadingInit(true);
    setErrorBanner(null);
    try {
      const token = await getIdToken();
      if (!token) {
        throw new Error('Sign in with Google to view VisionBench status and experiment history.');
      }
      const statusRes = await fetch('/api/visionbench/status', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!statusRes.ok) {
        throw new Error('Failed to initialize VisionBench API.');
      }
      const statusData = await statusRes.json();
      setAdapters(statusData.adapters ?? []);
      setHistory(statusData.experimentHistory ?? []);
      const gemini = (statusData.adapters ?? []).find(
        (a: AdapterInfo) => a.id === 'gemini-4-hydrogen' && a.available
      );
      setSelectedAdapterId(gemini ? gemini.id : 'offline-test-harness');

      if (token) {
        const genRes = await fetch('/api/visionbench/generate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ baseSeed: 20261206, sceneCount: 24 }),
        });
        if (genRes.ok) {
          const genData = await genRes.json();
          setDataset(genData.dataset);
          if (genData.dataset?.scenes?.[0]) {
            setSelectedSceneId(genData.dataset.scenes[0].sceneId);
          }
        }
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to reach VisionBench API.');
    } finally {
      setLoadingInit(false);
    }
  }, [getIdToken]);

  useEffect(() => {
    void loadStatusAndDataset();
  }, [loadStatusAndDataset]);

  const parsedSeed = useMemo(() => {
    const n = Number.parseInt(baseSeedInput, 10);
    return Number.isFinite(n) && n > 0 ? n : 20261206;
  }, [baseSeedInput]);

  const handleRegenerate = async () => {
    setRunningGenerate(true);
    setErrorBanner(null);
    try {
      const headers = await requireAuthHeaders();
      const res = await fetch('/api/visionbench/generate', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          baseSeed: parsedSeed,
          sceneCount: sceneCountInput,
          difficultyMode: difficultyModeInput,
          density: densityInput,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Scene generation failed.');
      setDataset(data.dataset);
      if (data.dataset?.scenes?.[0]) {
        setSelectedSceneId(data.dataset.scenes[0].sceneId);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Dataset generation failed.');
    } finally {
      setRunningGenerate(false);
    }
  };

  const handleRunEvaluation = async (overrideAdapterId?: string) => {
    setRunningEval(true);
    setErrorBanner(null);
    const chosenAdapter = overrideAdapterId ?? selectedAdapterId;
    try {
      const headers = await requireAuthHeaders();
      const res = await fetch('/api/visionbench/evaluate', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          baseSeed: parsedSeed,
          sceneCount: sceneCountInput,
          difficultyMode: difficultyModeInput,
          density: densityInput,
          adapterId: chosenAdapter,
          maxQuestions:
            chosenAdapter === 'gemini-4-hydrogen' || chosenAdapter === 'gemini-4-neon'
              ? Math.min(12, maxQuestionsInput)
              : maxQuestionsInput,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Evaluation run failed.');
      setDataset(data.dataset);
      setEvaluation(data.evaluation);

      const statusHeaders = await requireAuthHeaders();
      const statusRes = await fetch('/api/visionbench/status', { headers: statusHeaders });
      if (statusRes.ok) {
        const statusData = await statusRes.json();
        setHistory(statusData.experimentHistory ?? []);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Evaluation failed.');
    } finally {
      setRunningEval(false);
    }
  };

  const handleRunHackathonDemo = async () => {
    setRunningDemo(true);
    setErrorBanner(null);
    try {
      const headers = await requireAuthHeaders();
      const res = await fetch('/api/visionbench/demo', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          baseSeed: parsedSeed,
          sceneCount: Math.max(12, sceneCountInput),
          difficultyMode: difficultyModeInput,
          density: densityInput,
          adapterId: selectedAdapterId,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Hackathon demo run failed.');
      setDataset(data.dataset);
      setEvaluation(data.evaluation);
      setDemoSteps(data.steps ?? []);
      if (data.dataset?.scenes?.[0]) {
        setSelectedSceneId(data.dataset.scenes[0].sceneId);
      }
      const statusHeaders = await requireAuthHeaders();
      const statusRes = await fetch('/api/visionbench/status', { headers: statusHeaders });
      if (statusRes.ok) {
        const statusData = await statusRes.json();
        setHistory(statusData.experimentHistory ?? []);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Hackathon demo failed.');
    } finally {
      setRunningDemo(false);
    }
  };

  const handleExportDownload = async (
    format: 'json' | 'jsonl' | 'results_json' | 'csv' | 'report_md'
  ) => {
    setExportBusy(format);
    setErrorBanner(null);
    try {
      const headers = await requireAuthHeaders();
      const res = await fetch('/api/visionbench/export', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          baseSeed: dataset?.baseSeed ?? parsedSeed,
          sceneCount: dataset?.sceneCount ?? sceneCountInput,
          difficultyMode: dataset?.sceneConfig?.difficultyMode ?? difficultyModeInput,
          density: dataset?.sceneConfig?.density ?? densityInput,
          format,
          runId: evaluation?.runId,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Export failed.');
      }
      const blob = await res.blob();
      const filename =
        format === 'jsonl'
          ? 'SAMPLE_TASKS.jsonl'
          : format === 'results_json'
            ? 'SAMPLE_RESULTS.json'
            : format === 'report_md'
              ? 'VALIDATION_REPORT.md'
              : `${dataset?.datasetId ?? 'godx-visionbench'}.${format}`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Export download failed.');
    } finally {
      setExportBusy(null);
    }
  };

  const handleDownloadScenePng = async (scene: WarehouseSceneMetadata) => {
    setErrorBanner(null);
    try {
      const token = await getIdToken();
      if (!token) {
        throw new Error('Sign in with Google to download rendered VisionBench PNG scenes.');
      }
      const res = await fetch(buildSceneImageUrl(scene), {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        throw new Error(`PNG download failed (HTTP ${res.status}).`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = scene.imageFilename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'PNG download failed.');
    }
  };

  const handleCopyCommand = async () => {
    if (!dataset?.reproduceCommand) return;
    try {
      await navigator.clipboard.writeText(dataset.reproduceCommand);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // Fallback ignored in headless environments
    }
  };

  const sceneMap = useMemo(() => {
    const map = new Map<string, WarehouseSceneMetadata>();
    for (const s of dataset?.scenes ?? []) {
      map.set(s.sceneId, s);
    }
    return map;
  }, [dataset]);

  const activeScene = useMemo(() => {
    if (!dataset?.scenes?.length) return null;
    return sceneMap.get(selectedSceneId) ?? dataset.scenes[0];
  }, [dataset, sceneMap, selectedSceneId]);

  const activeSceneQuestions = useMemo(() => {
    if (!dataset || !activeScene) return [];
    return dataset.questions.filter((q) => q.sceneId === activeScene.sceneId);
  }, [dataset, activeScene]);

  const activeSceneRejected = useMemo(() => {
    if (!dataset || !activeScene) return [];
    return dataset.rejectedCandidates.filter((r) => r.sceneId === activeScene.sceneId);
  }, [dataset, activeScene]);

  const allErrors = useMemo(() => {
    if (!evaluation) return [];
    return evaluation.results.filter((r) => !r.isCorrect);
  }, [evaluation]);

  const filteredErrors = useMemo(() => {
    if (errorFilter === 'all') return allErrors;
    return allErrors.filter((e) => e.errorCategory === errorFilter);
  }, [allErrors, errorFilter]);

  const geminiAdapter = adapters.find((a) => a.id === 'gemini-4-hydrogen');

  const isLiveCameraTab = activeTab === 'live_camera';

  return (
    <div className="space-y-6">
      {/* Page Header — Live Camera Vision AI first, Synthetic Task Factory strictly separated */}
      <header className="flex flex-col gap-4 border-b border-white/[0.08] pb-5">
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2 text-xs font-mono text-cyan-400">
              {isLiveCameraTab ? (
                <Camera className="w-4 h-4 shrink-0" />
              ) : (
                <ScanEye className="w-4 h-4 shrink-0" />
              )}
              <span>
                {isLiveCameraTab
                  ? 'LIVE CAMERA VISION AI · MULTIMODAL PERCEPTION'
                  : 'VISUAL TASK FACTORY · SYNTHETIC WAREHOUSE BENCHMARK'}
              </span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white font-display">
              GOD-X VisionBench
            </h1>
            <p className="text-sm text-slate-400">
              {isLiveCameraTab
                ? 'Genuine browser camera perception powered by server-side Gemini multimodal vision — analyze real environments, objects, spatial relationships, obstacles, and safety hazards.'
                : 'Isolated synthetic warehouse scene generator, independent geometric answer oracle, model evaluation, error analysis, and reproducible dataset exports.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {isLiveCameraTab ? (
              <button
                type="button"
                onClick={() => setActiveTab('factory')}
                className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-lg bg-[#121722] hover:bg-[#192030] border border-white/[0.12] text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <ScanEye className="w-4 h-4 shrink-0 text-cyan-400" />
                <span>Open Synthetic Task Factory</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setActiveTab('live_camera')}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 text-sm font-semibold rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Camera className="w-4 h-4 shrink-0" />
                  <span>Live Camera AI</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleRunEvaluation()}
                  disabled={runningEval || loadingInit}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 text-sm font-semibold rounded-lg bg-[#121722] hover:bg-[#192030] border border-white/[0.12] text-white transition-colors disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <BarChart3 className="w-4 h-4 shrink-0 text-blue-400" />
                  <span>{runningEval ? 'Evaluating...' : 'Evaluate Model'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleRunHackathonDemo}
                  disabled={runningDemo || loadingInit}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 text-sm font-semibold rounded-lg bg-[#121722] hover:bg-[#192030] border border-white/[0.12] text-slate-200 transition-colors disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Play className="w-4 h-4 shrink-0 text-cyan-400" />
                  <span>{runningDemo ? 'Running Demo...' : 'Run 9-Step Demo'}</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Segmented Navigation Tabs (Mobile Horizontal Scroll, >=44px targets) */}
        <nav
          aria-label="VisionBench sections"
          className="flex items-center gap-1.5 overflow-x-auto pt-1"
        >
          {TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 min-h-[44px] px-4 py-2 text-sm font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'border-cyan-400/50 text-white bg-cyan-500/10'
                    : 'border-white/[0.06] text-slate-400 hover:text-slate-200 hover:bg-white/[0.03]'
                }`}
              >
                {tab.id === 'live_camera' && <Camera className="w-3.5 h-3.5 text-cyan-400 shrink-0" />}
                <span>
                  {tab.label}
                  {tab.id === 'errors' && evaluation ? ` (${allErrors.length})` : ''}
                </span>
              </button>
            );
          })}
        </nav>
      </header>

      {/* PRIMARY TAB: LIVE CAMERA VISION AI (Strictly isolated from Synthetic Benchmark) */}
      {isLiveCameraTab && <LiveCameraVisionPanel />}

      {/* SYNTHETIC VISUAL TASK FACTORY BENCHMARK HEADER & KPI STRIP */}
      {!isLiveCameraTab && (
        <>
          <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-x-4 gap-y-1 text-xs font-mono text-slate-400">
            <span>
              Scenes: <strong className="text-emerald-400">DETERMINISTICALLY GENERATED</strong>
            </span>
            <span aria-hidden="true" className="hidden sm:inline text-slate-600">·</span>
            <span>
              Ground Truth: <strong className="text-cyan-400">INDEPENDENT ORACLE VERIFIED</strong>
            </span>
            <span aria-hidden="true" className="hidden sm:inline text-slate-600">·</span>
            <span>
              Evaluation:{' '}
              {evaluation ? (
                evaluation.isSimulated ? (
                  <strong className="text-amber-300">
                    SIMULATED OFFLINE HARNESS (NOT REAL AI)
                  </strong>
                ) : (
                  <strong className="text-emerald-400">
                    REAL AI MODEL ({evaluation.modelId})
                  </strong>
                )
              ) : geminiAdapter?.available ? (
                <strong className="text-slate-200">Gemini Vision Ready</strong>
              ) : (
                <strong className="text-amber-300">
                  GEMINI_API_KEY Unset · Offline Test Harness Ready
                </strong>
              )}
            </span>
          </div>

          {!firebaseUser && (
            <div className="rounded-xl border border-cyan-500/30 bg-cyan-950/20 px-4 py-3 text-xs sm:text-sm text-cyan-100 flex flex-wrap items-center justify-between gap-3">
              <span>
                Sign in with Google to generate synthetic benchmark scenes, render PNGs, run live
                Gemini evaluations, and export reproducible datasets.
              </span>
              <button
                type="button"
                onClick={signInWithGoogle}
                className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign in with Google
              </button>
            </div>
          )}

          {errorBanner && (
            <div
              role="alert"
              className="rounded-xl border border-red-500/30 bg-red-950/30 px-4 py-3 text-sm text-red-200 flex items-start gap-2.5"
            >
              <AlertTriangle className="w-4 h-4 text-red-400 mt-0.5 shrink-0" />
              <span>{errorBanner}</span>
            </div>
          )}

          {evaluation?.isSimulated && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-950/20 px-4 py-3 text-xs sm:text-sm text-amber-200 flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
              <div>
                <span className="font-semibold text-amber-300">Offline Pipeline Test Harness Active: </span>
                <span>
                  {evaluation.dataProvenanceBanner}{' '}
                  {geminiAdapter?.available ? (
                    <>
                      Select <strong className="text-amber-100">Gemini Vision (Live AI Model)</strong>{' '}
                      in Model Evaluation to run live multimodal AI scoring.
                    </>
                  ) : (
                    <>
                      Configure <code className="font-mono text-amber-100">GEMINI_API_KEY</code> in
                      Settings &gt; Secrets to evaluate live Gemini multimodal vision models.
                    </>
                  )}
                </span>
              </div>
            </div>
          )}

          <section aria-label="Synthetic VisionBench summary metrics" className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4">
              <p className="text-xs text-slate-400">Generated Images</p>
              <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-white">
                {dataset ? dataset.sceneCount : '—'}
              </p>
              <p className="mt-1 text-[11px] font-mono text-slate-500">
                Seed {dataset?.baseSeed ?? parsedSeed}
              </p>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4">
              <p className="text-xs text-slate-400">Generated Tasks</p>
              <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-white">
                {dataset ? dataset.validationSummary.totalGeneratedCandidates : '—'}
              </p>
              <p className="mt-1 text-[11px] font-mono text-slate-500">
                {dataset
                  ? `${dataset.validationSummary.categoriesCovered.length}/${ALL_QUESTION_CATEGORIES.length} categories`
                  : `${ALL_QUESTION_CATEGORIES.length} categories`}
              </p>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4">
              <p className="text-xs text-slate-400">Verified Answers</p>
              <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-cyan-400">
                {dataset ? dataset.validationSummary.verifiedCount : '—'}
              </p>
              <p className="mt-1 text-[11px] font-mono text-slate-500">
                {dataset
                  ? `${dataset.validationSummary.rejectedCount} rejected (${dataset.validationSummary.ambiguityRejectionRate}%)`
                  : 'Oracle checked'}
              </p>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4">
              <p className="text-xs text-slate-400">Evaluated Responses</p>
              <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-white">
                {evaluation ? evaluation.evaluatedResponses : '0'}
              </p>
              <p className="mt-1 text-[11px] font-mono text-slate-500">
                {evaluation ? (evaluation.isSimulated ? 'Offline harness' : evaluation.modelId) : 'Not run yet'}
              </p>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4">
              <p className="text-xs text-slate-400">Overall Accuracy</p>
              <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-emerald-400">
                {evaluation ? `${evaluation.overallAccuracy}%` : '—'}
              </p>
              <p className="mt-1 text-[11px] font-mono text-slate-500">
                {evaluation ? `${evaluation.correctCount} correct` : 'Run evaluation'}
              </p>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4">
              <p className="text-xs text-slate-400">Avg Latency</p>
              <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-blue-300">
                {evaluation ? `${evaluation.latencyStats.avgMs}ms` : '—'}
              </p>
              <p className="mt-1 text-[11px] font-mono text-slate-500">
                {evaluation ? `p95 ${evaluation.latencyStats.p95Ms}ms · ${evaluation.errorRate}% err` : '0 evaluated'}
              </p>
            </div>
          </section>

          {evaluation && (
            <section
              aria-label="Competition reasoning accuracy breakdown"
              className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3"
            >
              <div className="rounded-xl border border-white/[0.06] bg-[#0b0e15] px-4 py-3">
                <p className="text-[11px] text-slate-400">Spatial Reasoning</p>
                <p className="mt-1 text-lg font-bold font-mono tabular-nums text-cyan-300">
                  {evaluation.spatialReasoningAccuracy}%
                </p>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-[#0b0e15] px-4 py-3">
                <p className="text-[11px] text-slate-400">Object Counting</p>
                <p className="mt-1 text-lg font-bold font-mono tabular-nums text-emerald-300">
                  {evaluation.objectCountingAccuracy}%
                </p>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-[#0b0e15] px-4 py-3">
                <p className="text-[11px] text-slate-400">Distance Est. (±0.75m)</p>
                <p className="mt-1 text-lg font-bold font-mono tabular-nums text-blue-300">
                  {evaluation.distanceEstimationAccuracy}%
                </p>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-[#0b0e15] px-4 py-3">
                <p className="text-[11px] text-slate-400">Ambiguity Rejection</p>
                <p className="mt-1 text-lg font-bold font-mono tabular-nums text-amber-300">
                  {evaluation.ambiguityRejectionRate}%
                </p>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-[#0b0e15] px-4 py-3">
                <p className="text-[11px] text-slate-400">Invalid Questions</p>
                <p className="mt-1 text-lg font-bold font-mono tabular-nums text-slate-200">
                  {evaluation.invalidQuestionRate}%
                </p>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-[#0b0e15] px-4 py-3">
                <p className="text-[11px] text-slate-400">Invalid Responses</p>
                <p className="mt-1 text-lg font-bold font-mono tabular-nums text-rose-300">
                  {evaluation.invalidResponseRate}%
                </p>
              </div>
            </section>
          )}
        </>
      )}

      {/* TAB 1: OVERVIEW & 9-STEP HACKATHON DEMO */}
      {activeTab === 'overview' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left: 9-Step Hackathon Demo Flow */}
          <div className="lg:col-span-7 rounded-xl border border-white/[0.08] bg-[#0f131c] p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-white">
                  End-to-End Hackathon Demo Pipeline
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Reproducible 9-step execution distinguishing generated, oracle-verified, and evaluated/simulated outputs.
                </p>
              </div>
              <span className="text-xs font-mono text-slate-500 whitespace-nowrap">
                {demoSteps.length > 0 ? '9 / 9 steps executed' : 'Ready to run'}
              </span>
            </div>

            {demoSteps.length === 0 ? (
              <div className="rounded-lg border border-dashed border-white/[0.12] bg-[#0b0e15] p-5 space-y-3">
                <p className="text-sm text-slate-300">
                  Click <strong className="text-cyan-400">Run 9-Step Demo</strong> above to generate
                  all {sceneCountInput} warehouse PNG scenes from seed{' '}
                  <code className="font-mono text-slate-200">{parsedSeed}</code>, verify every
                  ground-truth answer with the independent geometric oracle, run model scoring, and
                  populate the Error Analysis workbench.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-400 font-mono">
                  <div>1. Deterministic PNG warehouse scenes</div>
                  <div>2. Structured coordinates &amp; bounding boxes</div>
                  <div>3. 10 spatial reasoning task categories</div>
                  <div>4. Independent oracle &amp; ambiguity filter</div>
                  <div>5. Provider-independent vision evaluation</div>
                  <div>6. Exact, normalized, numeric &amp; spatial scoring</div>
                  <div>7. Category-wise benchmark metrics</div>
                  <div>8. Automated error taxonomy inspection</div>
                  <div>9. JSON / JSONL / CSV / Markdown exports</div>
                </div>
              </div>
            ) : (
              <ol className="divide-y divide-white/[0.06]">
                {demoSteps.map((step) => (
                  <li key={step.stepNumber} className="py-3 flex items-start gap-3">
                    <span className="w-6 h-6 rounded-md bg-cyan-500/15 text-cyan-300 font-mono text-xs font-semibold flex items-center justify-center shrink-0 mt-0.5">
                      {step.stepNumber}
                    </span>
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                        <span className="text-sm font-medium text-white">{step.title}</span>
                        <span
                          className={`text-[11px] font-mono font-semibold ${
                            step.provenanceTag === 'SIMULATED_OFFLINE'
                              ? 'text-amber-300'
                              : step.provenanceTag === 'VERIFIED'
                                ? 'text-cyan-400'
                                : step.provenanceTag === 'EVALUATED_REAL_AI'
                                  ? 'text-emerald-400'
                                  : 'text-slate-400'
                          }`}
                        >
                          [{step.provenanceTag}]
                        </span>
                      </div>
                      <p className="text-xs text-slate-400 leading-relaxed">{step.detail}</p>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>

          {/* Right: Featured Scene Preview & Category Accuracy Chart */}
          <div className="lg:col-span-5 space-y-6">
            {activeScene && (
              <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] overflow-hidden">
                <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold text-white truncate">
                      Featured Synthetic Scene · {activeScene.sceneId}
                    </h3>
                    <p className="text-[11px] font-mono text-slate-400 truncate">
                      {activeScene.difficulty.toUpperCase()} · {activeScene.objects.length} objects · Seed {activeScene.seed}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('factory')}
                    className="text-xs font-medium text-cyan-400 hover:text-cyan-300 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Inspect Scene →
                  </button>
                </div>
                <div className="bg-[#090b10] p-3">
                  <AuthenticatedSceneImage
                    scene={activeScene}
                    getIdToken={getIdToken}
                    alt={`Warehouse robotics synthetic benchmark scene ${activeScene.sceneId}`}
                    className="w-full h-auto rounded-lg border border-white/[0.08]"
                  />
                </div>
              </div>
            )}

            <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-white">Category-Wise Accuracy</h3>
                {evaluation && (
                  <span className="text-[11px] font-mono text-slate-400">
                    {evaluation.isSimulated ? 'Simulated Harness' : evaluation.modelId}
                  </span>
                )}
              </div>

              {!evaluation ? (
                <p className="text-xs text-slate-400">
                  Run the 9-Step Demo or Model Evaluation to view per-category spatial reasoning accuracy.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {evaluation.categoryMetrics.map((m) => (
                    <div key={m.category} className="space-y-1">
                      <div className="flex items-center justify-between text-xs gap-2">
                        <span className="text-slate-300 truncate">{m.label}</span>
                        <span className="font-mono tabular-nums text-slate-200 whitespace-nowrap">
                          {m.accuracy}% ({m.correct}/{m.total})
                        </span>
                      </div>
                      <div className="h-2 rounded-full bg-white/[0.06] overflow-hidden">
                        <div
                          className={`h-full rounded-full ${
                            m.accuracy >= 75
                              ? 'bg-emerald-400'
                              : m.accuracy >= 55
                                ? 'bg-cyan-400'
                                : 'bg-rose-400'
                          }`}
                          style={{ width: `${Math.max(2, Math.min(100, m.accuracy))}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: SCENE FACTORY & INDEPENDENT ORACLE */}
      {activeTab === 'factory' && (
        <div className="space-y-6">
          {/* Deterministic Generation Controls */}
          <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4 flex flex-col xl:flex-row xl:items-end gap-4">
            <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-400">Fixed Random Seed</span>
                <input
                  type="text"
                  value={baseSeedInput}
                  onChange={(e) => setBaseSeedInput(e.target.value)}
                  className="w-full min-h-[42px] rounded-lg border border-white/[0.1] bg-[#090b10] px-3 text-sm font-mono text-white focus:border-cyan-400 focus:outline-none"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-400">Scene Count (1–30)</span>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={sceneCountInput}
                  onChange={(e) =>
                    setSceneCountInput(Math.max(1, Math.min(30, Number(e.target.value) || 24)))
                  }
                  className="w-full min-h-[42px] rounded-lg border border-white/[0.1] bg-[#090b10] px-3 text-sm font-mono text-white focus:border-cyan-400 focus:outline-none"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-400">Difficulty Mode</span>
                <select
                  value={difficultyModeInput}
                  onChange={(e) => setDifficultyModeInput(e.target.value as SceneDifficultyMode)}
                  className="w-full min-h-[42px] rounded-lg border border-white/[0.1] bg-[#090b10] px-3 text-sm font-mono text-white focus:border-cyan-400 focus:outline-none"
                >
                  <option value="mixed">mixed (easy/med/hard)</option>
                  <option value="easy">easy</option>
                  <option value="medium">medium</option>
                  <option value="hard">hard</option>
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-400">Object Density</span>
                <select
                  value={densityInput}
                  onChange={(e) => setDensityInput(e.target.value as SceneDensity)}
                  className="w-full min-h-[42px] rounded-lg border border-white/[0.1] bg-[#090b10] px-3 text-sm font-mono text-white focus:border-cyan-400 focus:outline-none"
                >
                  <option value="sparse">sparse</option>
                  <option value="standard">standard</option>
                  <option value="dense">dense</option>
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-400">Inspect Scene</span>
                <select
                  value={activeScene?.sceneId ?? ''}
                  onChange={(e) => setSelectedSceneId(e.target.value)}
                  className="w-full min-h-[42px] rounded-lg border border-white/[0.1] bg-[#090b10] px-3 text-sm font-mono text-white focus:border-cyan-400 focus:outline-none"
                >
                  {(dataset?.scenes ?? []).map((s) => (
                    <option key={s.sceneId} value={s.sceneId}>
                      {s.sceneId} · {s.difficulty} · {s.objects.length} objs
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <button
              type="button"
              onClick={handleRegenerate}
              disabled={runningGenerate}
              className="inline-flex items-center justify-center gap-2 min-h-[42px] px-4 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-4 h-4 ${runningGenerate ? 'animate-spin' : ''}`} />
              <span>{runningGenerate ? 'Generating...' : 'Regenerate Dataset'}</span>
            </button>
          </div>

          {activeScene && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* PNG Canvas with Optional Exact SVG Bounding Box & Corridor Overlay */}
              <div className="lg:col-span-7 rounded-xl border border-white/[0.08] bg-[#0f131c] overflow-hidden">
                <div className="px-4 py-3 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-white">
                      {activeScene.imageFilename} · {activeScene.width}×{activeScene.height} PNG
                    </h2>
                    <p className="text-[11px] font-mono text-slate-400">
                      Difficulty: {activeScene.difficulty} · Seed: {activeScene.seed} · Scale: {activeScene.pixelsPerMeter}px/m
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowOverlay((v) => !v)}
                      className={`inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                        showOverlay
                          ? 'bg-cyan-500/15 border-cyan-400/50 text-cyan-300'
                          : 'bg-[#090b10] border-white/[0.1] text-slate-300 hover:text-white'
                      }`}
                    >
                      <Layers className="w-3.5 h-3.5" />
                      <span>{showOverlay ? 'Hide BBox Overlay' : 'Show BBox Overlay'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDownloadScenePng(activeScene)}
                      className="inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-lg text-xs font-medium bg-[#090b10] border border-white/[0.1] text-slate-300 hover:text-white whitespace-nowrap cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5" />
                      <span>PNG</span>
                    </button>
                  </div>
                </div>

                <div className="p-3 bg-[#090b10]">
                  <div className="relative w-full overflow-hidden rounded-lg border border-white/[0.08]">
                    <AuthenticatedSceneImage
                      scene={activeScene}
                      getIdToken={getIdToken}
                      alt={`Rendered synthetic scene ${activeScene.sceneId}`}
                      className="block w-full h-auto"
                    />
                    {showOverlay && (
                      <svg
                        viewBox={`0 0 ${activeScene.width} ${activeScene.height}`}
                        className="absolute inset-0 w-full h-full pointer-events-none"
                      >
                        {activeScene.pathAnalyses.slice(0, 1).map((p) => {
                          const robot = activeScene.objects.find((o) => o.id === p.robotId);
                          const target = activeScene.objects.find((o) => o.id === p.targetId);
                          if (!robot || !target) return null;
                          return (
                            <line
                              key={`${p.robotId}-${p.targetId}`}
                              x1={robot.center.x}
                              y1={robot.center.y}
                              x2={target.center.x}
                              y2={target.center.y}
                              stroke={p.status === 'blocked' ? '#fb7185' : '#34d399'}
                              strokeWidth={3}
                              strokeDasharray="8 6"
                            />
                          );
                        })}
                        {activeScene.objects.map((obj) => (
                          <g key={obj.id}>
                            <rect
                              x={obj.bbox.xMin}
                              y={obj.bbox.yMin}
                              width={obj.bbox.width}
                              height={obj.bbox.height}
                              fill="none"
                              stroke={obj.type === 'safety_zone' ? '#34d399' : '#38bdf8'}
                              strokeWidth={obj.type === 'safety_zone' ? 1.5 : 2}
                              strokeDasharray={obj.type === 'safety_zone' ? '5 4' : undefined}
                            />
                            <circle cx={obj.center.x} cy={obj.center.y} r={3} fill="#ffffff" />
                          </g>
                        ))}
                      </svg>
                    )}
                  </div>
                </div>
              </div>

              {/* Right: Structured Metadata & Path Clearances */}
              <div className="lg:col-span-5 space-y-4">
                <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4 space-y-3">
                  <h3 className="text-sm font-semibold text-white">
                    Robot-to-Target Corridor Geometry
                  </h3>
                  <div className="space-y-2">
                    {activeScene.pathAnalyses.map((pa) => (
                      <div
                        key={`${pa.robotId}-${pa.targetId}`}
                        className="rounded-lg border border-white/[0.06] bg-[#090b10] px-3 py-2.5 text-xs font-mono space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-white font-semibold">
                            {pa.robotId} → {pa.targetId}
                          </span>
                          <span
                            className={
                              pa.status === 'blocked' ? 'text-rose-400 font-semibold' : 'text-emerald-400 font-semibold'
                            }
                          >
                            {pa.status.toUpperCase()}
                          </span>
                        </div>
                        <div className="text-slate-400">
                          Distance: {pa.directDistancePx}px ({pa.directDistanceMeters}m) · Min Clearance: {pa.minClearancePx}px (r={pa.robotRadiusPx}px)
                        </div>
                        {pa.blockingObstacleIds.length > 0 && (
                          <div className="text-rose-300">
                            Blockers: {pa.blockingObstacleIds.join(', ')}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] overflow-hidden">
                  <div className="px-4 py-3 border-b border-white/[0.08]">
                    <h3 className="text-sm font-semibold text-white">
                      Structured Object Coordinates ({activeScene.objects.length})
                    </h3>
                  </div>
                  <div className="max-h-72 overflow-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-[#0b0e15] text-slate-400 sticky top-0">
                        <tr>
                          <th className="px-3 py-2 font-medium">ID</th>
                          <th className="px-3 py-2 font-medium">Type</th>
                          <th className="px-3 py-2 font-medium">Center</th>
                          <th className="px-3 py-2 font-medium">BBox (x,y,w,h)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/[0.05] font-mono">
                        {activeScene.objects.map((o) => (
                          <tr key={o.id} className="hover:bg-white/[0.02]">
                            <td className="px-3 py-2 text-cyan-300 font-semibold">{o.id}</td>
                            <td className="px-3 py-2 text-slate-300">{o.type}</td>
                            <td className="px-3 py-2 text-slate-300 tabular-nums">
                              ({o.center.x}, {o.center.y})
                            </td>
                            <td className="px-3 py-2 text-slate-400 tabular-nums">
                              [{o.bbox.xMin}, {o.bbox.yMin}, {o.bbox.width}, {o.bbox.height}]
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Oracle Verified Questions for Selected Scene */}
          <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] overflow-hidden">
            <div className="px-4 py-3 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-white">
                  Independent Oracle Tasks for {activeScene?.sceneId} ({activeSceneQuestions.length} verified)
                </h3>
                <p className="text-xs text-slate-400">
                  Every expected answer is computed directly from scene geometry and independently re-verified.
                </p>
              </div>
              {activeSceneRejected.length > 0 && (
                <span className="text-xs font-mono text-amber-300">
                  {activeSceneRejected.length} borderline candidate(s) rejected
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs min-w-[720px]">
                <thead className="bg-[#0b0e15] text-slate-400">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">ID</th>
                    <th className="px-4 py-2.5 font-medium">Category</th>
                    <th className="px-4 py-2.5 font-medium">Question</th>
                    <th className="px-4 py-2.5 font-medium">Verified Answer</th>
                    <th className="px-4 py-2.5 font-medium">Independent Oracle Calculation</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06]">
                  {activeSceneQuestions.map((q) => (
                    <tr key={q.questionId} className="hover:bg-white/[0.02] align-top">
                      <td className="px-4 py-3 font-mono text-slate-300 whitespace-nowrap">
                        {q.questionId}
                      </td>
                      <td className="px-4 py-3 text-slate-300 whitespace-nowrap">
                        {QUESTION_CATEGORY_LABELS[q.category]}
                      </td>
                      <td className="px-4 py-3 text-slate-200 max-w-sm">{q.questionText}</td>
                      <td className="px-4 py-3 font-mono font-semibold text-cyan-300 whitespace-nowrap">
                        {q.expectedAnswer}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-400 max-w-md">
                        {q.oracleCalculation}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Ambiguity Rejection Audit Trail */}
          {dataset && dataset.rejectedCandidates.length > 0 && (
            <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-white">
                  Automated Ambiguity Filter Log ({dataset.rejectedCandidates.length} rejected · {dataset.validationSummary.ambiguityRejectionRate}% rejection rate)
                </h3>
                <span className="text-[11px] font-mono text-slate-400">
                  oracle v{dataset.oracleVersion}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Candidates failing geometric separation margins, safe-zone boundary margins, overlapping checks, or unique-answer guarantees are explicitly rejected and audited.
              </p>
              <div className="max-h-56 overflow-y-auto divide-y divide-white/[0.05] text-xs font-mono">
                {dataset.rejectedCandidates.slice(0, 20).map((r, idx) => (
                  <div key={`${r.sceneId}-${r.category}-${idx}`} className="py-2 flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-3">
                    <span className="text-amber-300 shrink-0">
                      {r.sceneId} · {r.category}
                    </span>
                    <span className="text-rose-300 shrink-0">[{r.rejectionCode}]</span>
                    <span className="text-slate-400">{r.reason}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: MODEL EVALUATION & EXPERIMENT HISTORY */}
      {activeTab === 'evaluation' && (
        <div className="space-y-6">
          {/* Adapter Picker */}
          <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-white">
                  Provider-Independent Vision Model Evaluation
                </h2>
                <p className="text-xs text-slate-400">
                  Live AI models receive ONLY the rendered PNG image and question text — never scene metadata or oracle answers.
                </p>
              </div>
              <div className="flex items-center gap-2.5">
                <label className="flex items-center gap-2 text-xs text-slate-400">
                  <span>Max Tasks</span>
                  <input
                    type="number"
                    min={1}
                    max={dataset?.questions.length ?? 240}
                    value={maxQuestionsInput}
                    onChange={(e) => setMaxQuestionsInput(Math.max(1, Number(e.target.value) || 24))}
                    className="w-20 min-h-[38px] rounded-lg border border-white/[0.1] bg-[#090b10] px-2.5 font-mono text-white"
                  />
                </label>
                <button
                  type="button"
                  onClick={() => handleRunEvaluation()}
                  disabled={runningEval}
                  className="inline-flex items-center gap-2 min-h-[40px] px-4 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                >
                  <Play className="w-4 h-4" />
                  <span>{runningEval ? 'Running...' : 'Run Evaluation'}</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {adapters.map((adapter) => {
                const selected = selectedAdapterId === adapter.id;
                return (
                  <button
                    key={adapter.id}
                    type="button"
                    onClick={() => setSelectedAdapterId(adapter.id)}
                    className={`text-left rounded-xl border p-4 transition-colors cursor-pointer ${
                      selected
                        ? 'border-cyan-400/60 bg-cyan-950/20'
                        : 'border-white/[0.08] bg-[#090b10] hover:border-white/[0.18]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-white">{adapter.name}</span>
                      <span
                        className={`text-[11px] font-mono font-semibold ${
                          adapter.isSimulated
                            ? 'text-amber-300'
                            : adapter.available
                              ? 'text-emerald-400'
                              : 'text-slate-500'
                        }`}
                      >
                        {adapter.isSimulated
                          ? 'SIMULATED HARNESS'
                          : adapter.available
                            ? 'LIVE KEY READY'
                            : 'KEY REQUIRED'}
                      </span>
                    </div>
                    <p className="mt-1.5 text-xs text-slate-400 leading-relaxed">
                      {adapter.description}
                    </p>
                    {adapter.setupHint && (
                      <p className="mt-2 text-[11px] font-mono text-amber-300/90">
                        {adapter.setupHint}
                      </p>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Category Metrics Table + Evaluated Responses */}
          {evaluation && (
            <>
              <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] overflow-hidden">
                <div className="px-4 py-3 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-white">
                    Category-Wise Benchmark Breakdown
                  </h3>
                  <span className="text-xs font-mono text-slate-400">
                    Run {evaluation.runId} · Exact Matches: {evaluation.exactMatchCount}/{evaluation.evaluatedResponses}
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs min-w-[540px]">
                    <thead className="bg-[#0b0e15] text-slate-400">
                      <tr>
                        <th className="px-4 py-2.5 font-medium">Task Category</th>
                        <th className="px-4 py-2.5 font-medium">Total</th>
                        <th className="px-4 py-2.5 font-medium">Correct</th>
                        <th className="px-4 py-2.5 font-medium">Errors</th>
                        <th className="px-4 py-2.5 font-medium">Accuracy</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.05] font-mono tabular-nums">
                      {evaluation.categoryMetrics.map((m) => (
                        <tr key={m.category} className="hover:bg-white/[0.02]">
                          <td className="px-4 py-2.5 font-sans text-slate-200">{m.label}</td>
                          <td className="px-4 py-2.5 text-slate-300">{m.total}</td>
                          <td className="px-4 py-2.5 text-emerald-400">{m.correct}</td>
                          <td className="px-4 py-2.5 text-rose-400">{m.errors}</td>
                          <td className="px-4 py-2.5 text-white font-semibold">{m.accuracy}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] overflow-hidden">
                <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-white">
                    Evaluated Responses (Showing first 40 of {evaluation.results.length})
                  </h3>
                  <button
                    type="button"
                    onClick={() => setActiveTab('errors')}
                    className="text-xs font-medium text-rose-300 hover:text-rose-200 cursor-pointer"
                  >
                    Inspect All {allErrors.length} Errors →
                  </button>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs min-w-[840px]">
                    <thead className="bg-[#0b0e15] text-slate-400">
                      <tr>
                        <th className="px-4 py-2.5 font-medium">Question ID</th>
                        <th className="px-4 py-2.5 font-medium">Category</th>
                        <th className="px-4 py-2.5 font-medium">Question</th>
                        <th className="px-4 py-2.5 font-medium">Oracle Answer</th>
                        <th className="px-4 py-2.5 font-medium">Model Response</th>
                        <th className="px-4 py-2.5 font-medium">Latency</th>
                        <th className="px-4 py-2.5 font-medium">Result</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.05]">
                      {evaluation.results.slice(0, 40).map((r) => (
                        <tr key={r.questionId} className="hover:bg-white/[0.02] align-top">
                          <td className="px-4 py-2.5 font-mono text-slate-300 whitespace-nowrap">
                            {r.questionId}
                          </td>
                          <td className="px-4 py-2.5 text-slate-300 whitespace-nowrap">
                            {QUESTION_CATEGORY_LABELS[r.category]}
                          </td>
                          <td className="px-4 py-2.5 text-slate-200 max-w-xs">{r.questionText}</td>
                          <td className="px-4 py-2.5 font-mono text-cyan-300 font-semibold whitespace-nowrap">
                            {r.expectedAnswer}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-slate-200 max-w-[180px] break-words">
                            {r.rawModelResponse}
                          </td>
                          <td className="px-4 py-2.5 font-mono tabular-nums text-slate-400 whitespace-nowrap">
                            {r.latencyMs}ms
                          </td>
                          <td className="px-4 py-2.5 whitespace-nowrap">
                            {r.isCorrect ? (
                              <span className="inline-flex items-center gap-1 text-emerald-400 font-mono">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                {r.exactMatch ? 'Exact' : 'Normalized'}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-rose-400 font-mono">
                                <XCircle className="w-3.5 h-3.5" />
                                {r.errorCategory}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {/* Experiment History */}
          <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] overflow-hidden">
            <div className="px-4 py-3 border-b border-white/[0.08]">
              <h3 className="text-sm font-semibold text-white">
                Experiment History ({history.length})
              </h3>
            </div>
            {history.length === 0 ? (
              <p className="p-4 text-xs text-slate-400">
                No benchmark evaluation runs recorded in this session yet.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs min-w-[640px]">
                  <thead className="bg-[#0b0e15] text-slate-400">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Run ID</th>
                      <th className="px-4 py-2.5 font-medium">Adapter</th>
                      <th className="px-4 py-2.5 font-medium">Seed / Scenes</th>
                      <th className="px-4 py-2.5 font-medium">Tasks</th>
                      <th className="px-4 py-2.5 font-medium">Accuracy</th>
                      <th className="px-4 py-2.5 font-medium">Provenance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05] font-mono tabular-nums">
                    {history.map((h) => (
                      <tr key={h.runId} className="hover:bg-white/[0.02]">
                        <td className="px-4 py-2.5 text-slate-300">{h.runId}</td>
                        <td className="px-4 py-2.5 font-sans text-slate-200">{h.adapterName}</td>
                        <td className="px-4 py-2.5 text-slate-400">
                          {h.baseSeed} · {h.sceneCount} scenes
                        </td>
                        <td className="px-4 py-2.5 text-slate-300">{h.evaluatedResponses}</td>
                        <td className="px-4 py-2.5 text-emerald-400 font-semibold">
                          {h.overallAccuracy}%
                        </td>
                        <td className="px-4 py-2.5">
                          <span className={h.isSimulated ? 'text-amber-300' : 'text-emerald-400'}>
                            {h.isSimulated ? 'SIMULATED' : 'REAL_AI'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: ERROR ANALYSIS WORKBENCH */}
      {activeTab === 'errors' && (
        <div className="space-y-5">
          {!evaluation ? (
            <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-6 text-center space-y-3">
              <p className="text-sm text-slate-300">
                Run an evaluation or the 9-Step Demo first to inspect visual failure cases.
              </p>
              <button
                type="button"
                onClick={handleRunHackathonDemo}
                className="inline-flex items-center gap-2 min-h-[44px] px-4 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-sm font-semibold cursor-pointer"
              >
                <Play className="w-4 h-4" />
                <span>Run 9-Step Demo Now</span>
              </button>
            </div>
          ) : (
            <>
              {/* Error Filter Strip */}
              <div className="flex flex-wrap items-center gap-2">
                {ERROR_FILTER_OPTIONS.map((opt) => {
                  const count =
                    opt.id === 'all'
                      ? allErrors.length
                      : allErrors.filter((e) => e.errorCategory === opt.id).length;
                  const active = errorFilter === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setErrorFilter(opt.id)}
                      className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                        active
                          ? 'bg-rose-500/15 border-rose-400/50 text-rose-200'
                          : 'bg-[#0f131c] border-white/[0.08] text-slate-400 hover:text-white'
                      }`}
                    >
                      {opt.label} ({count})
                    </button>
                  );
                })}
              </div>

              {/* Error Inspection Cards: Image + Question + Ground Truth + Model Response */}
              {filteredErrors.length === 0 ? (
                <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-6 text-sm text-slate-400">
                  No failure cases recorded under this error filter.
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {filteredErrors.slice(0, 20).map((err) => {
                    const scene = sceneMap.get(err.sceneId);
                    return (
                      <article
                        key={err.questionId}
                        className="rounded-xl border border-white/[0.08] bg-[#0f131c] overflow-hidden flex flex-col"
                      >
                        <div className="px-4 py-3 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-mono text-slate-300">
                            {err.questionId} · {QUESTION_CATEGORY_LABELS[err.category]}
                          </span>
                          <span className="text-xs font-mono font-semibold text-rose-400">
                            {err.errorCategory.toUpperCase()}
                          </span>
                        </div>
                        <div className="p-4 grid grid-cols-1 sm:grid-cols-12 gap-4 flex-1">
                          {scene && (
                            <div className="sm:col-span-5">
                              <AuthenticatedSceneImage
                                scene={scene}
                                getIdToken={getIdToken}
                                alt={`Failure case scene ${scene.sceneId}`}
                                className="w-full h-auto rounded-lg border border-white/[0.08]"
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedSceneId(scene.sceneId);
                                  setShowOverlay(true);
                                  setActiveTab('factory');
                                }}
                                className="mt-2 inline-flex items-center gap-1 text-xs text-cyan-400 hover:text-cyan-300 cursor-pointer"
                              >
                                <Eye className="w-3.5 h-3.5" />
                                <span>Open with BBox Overlay</span>
                              </button>
                            </div>
                          )}
                          <div className="sm:col-span-7 space-y-2.5 text-xs">
                            <p className="text-sm text-white font-medium leading-snug">
                              {err.questionText}
                            </p>
                            <div className="grid grid-cols-2 gap-2 font-mono">
                              <div className="rounded-lg bg-[#090b10] border border-cyan-500/20 p-2.5">
                                <span className="block text-[10px] text-slate-400">
                                  ORACLE GROUND TRUTH
                                </span>
                                <span className="mt-0.5 block text-sm font-semibold text-cyan-300">
                                  {err.expectedAnswer}
                                </span>
                              </div>
                              <div className="rounded-lg bg-[#090b10] border border-rose-500/25 p-2.5">
                                <span className="block text-[10px] text-slate-400">
                                  {evaluation.isSimulated ? 'HARNESS RESPONSE' : 'MODEL RESPONSE'}
                                </span>
                                <span className="mt-0.5 block text-sm font-semibold text-rose-300 break-words">
                                  {err.rawModelResponse}
                                </span>
                              </div>
                            </div>
                            <p className="text-slate-300 leading-relaxed">{err.errorExplanation}</p>
                            <p className="font-mono text-[11px] text-slate-500 break-words">
                              Oracle: {err.oracleCalculation}
                            </p>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 5: EXPORT & REPRODUCIBILITY */}
      {activeTab === 'export' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7 rounded-xl border border-white/[0.08] bg-[#0f131c] p-5 space-y-4">
            <div>
              <h2 className="text-base font-semibold text-white">
                Export Benchmark Dataset &amp; Evaluation Artifacts
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Download machine-readable datasets, evaluation CSVs, rendered PNG scenes, and full Markdown benchmark reports.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => handleExportDownload('jsonl')}
                disabled={exportBusy !== null}
                className="flex items-center gap-3 min-h-[56px] p-3.5 rounded-xl border border-white/[0.08] bg-[#090b10] hover:border-cyan-400/50 text-left transition-colors cursor-pointer"
              >
                <FileCode2 className="w-5 h-5 text-blue-400 shrink-0" />
                <div className="min-w-0">
                  <span className="block text-sm font-semibold text-white">
                    {exportBusy === 'jsonl' ? 'Exporting JSONL...' : 'SAMPLE_TASKS.jsonl'}
                  </span>
                  <span className="block text-xs text-slate-400 truncate">
                    Line-delimited oracle-verified tasks
                  </span>
                </div>
                <Download className="w-4 h-4 text-slate-500 ml-auto shrink-0" />
              </button>

              <button
                type="button"
                onClick={() => handleExportDownload('results_json')}
                disabled={exportBusy !== null || !evaluation}
                className="flex items-center gap-3 min-h-[56px] p-3.5 rounded-xl border border-white/[0.08] bg-[#090b10] hover:border-cyan-400/50 text-left transition-colors cursor-pointer disabled:opacity-50"
              >
                <FileJson className="w-5 h-5 text-emerald-400 shrink-0" />
                <div className="min-w-0">
                  <span className="block text-sm font-semibold text-white">
                    {exportBusy === 'results_json' ? 'Exporting Results...' : 'SAMPLE_RESULTS.json'}
                  </span>
                  <span className="block text-xs text-slate-400 truncate">
                    {evaluation ? 'Metrics, latency & per-task scores' : 'Run evaluation first'}
                  </span>
                </div>
                <Download className="w-4 h-4 text-slate-500 ml-auto shrink-0" />
              </button>

              <button
                type="button"
                onClick={() => handleExportDownload('json')}
                disabled={exportBusy !== null}
                className="flex items-center gap-3 min-h-[56px] p-3.5 rounded-xl border border-white/[0.08] bg-[#090b10] hover:border-cyan-400/50 text-left transition-colors cursor-pointer"
              >
                <FileJson className="w-5 h-5 text-cyan-400 shrink-0" />
                <div className="min-w-0">
                  <span className="block text-sm font-semibold text-white">
                    {exportBusy === 'json' ? 'Exporting JSON...' : 'Full Dataset JSON'}
                  </span>
                  <span className="block text-xs text-slate-400 truncate">
                    Scenes, bboxes, oracle tasks &amp; rejections
                  </span>
                </div>
                <Download className="w-4 h-4 text-slate-500 ml-auto shrink-0" />
              </button>

              <button
                type="button"
                onClick={() => handleExportDownload('csv')}
                disabled={exportBusy !== null}
                className="flex items-center gap-3 min-h-[56px] p-3.5 rounded-xl border border-white/[0.08] bg-[#090b10] hover:border-cyan-400/50 text-left transition-colors cursor-pointer"
              >
                <FileSpreadsheet className="w-5 h-5 text-emerald-400 shrink-0" />
                <div className="min-w-0">
                  <span className="block text-sm font-semibold text-white">
                    {exportBusy === 'csv' ? 'Exporting CSV...' : 'Benchmark CSV'}
                  </span>
                  <span className="block text-xs text-slate-400 truncate">
                    Tasks + evaluation scores &amp; error labels
                  </span>
                </div>
                <Download className="w-4 h-4 text-slate-500 ml-auto shrink-0" />
              </button>

              <button
                type="button"
                onClick={() => handleExportDownload('report_md')}
                disabled={exportBusy !== null}
                className="sm:col-span-2 flex items-center gap-3 min-h-[56px] p-3.5 rounded-xl border border-white/[0.08] bg-[#090b10] hover:border-cyan-400/50 text-left transition-colors cursor-pointer"
              >
                <FileText className="w-5 h-5 text-amber-400 shrink-0" />
                <div className="min-w-0">
                  <span className="block text-sm font-semibold text-white">
                    {exportBusy === 'report_md' ? 'Exporting Report...' : 'VALIDATION_REPORT.md'}
                  </span>
                  <span className="block text-xs text-slate-400 truncate">
                    Full validation summary, rejection breakdown, accuracy tables &amp; provenance
                  </span>
                </div>
                <Download className="w-4 h-4 text-slate-500 ml-auto shrink-0" />
              </button>
            </div>
          </div>

          <div className="lg:col-span-5 rounded-xl border border-white/[0.08] bg-[#0f131c] p-5 space-y-4">
            <h2 className="text-base font-semibold text-white">Bit-for-Bit Reproducibility</h2>
            <p className="text-xs text-slate-400 leading-relaxed">
              Every scene coordinate, bounding box, PNG pixel, and oracle verification is generated
              deterministically using a seeded Mulberry32 PRNG and pure TypeScript PNG encoder with
              zero external rendering variance.
            </p>
            <div className="rounded-lg border border-white/[0.08] bg-[#090b10] p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-mono text-slate-400">REPRODUCE CLI COMMAND</span>
                <button
                  type="button"
                  onClick={handleCopyCommand}
                  className="inline-flex items-center gap-1 text-xs text-cyan-400 hover:text-cyan-300 cursor-pointer"
                >
                  {copiedCmd ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedCmd ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              <pre className="text-xs font-mono text-cyan-200 whitespace-pre-wrap break-all">
                {dataset?.reproduceCommand ??
                  `npx --yes tsx src/visionbench/generateSubmission.ts --seed ${parsedSeed} --scenes ${sceneCountInput}`}
              </pre>
            </div>
            <div className="rounded-lg border border-white/[0.06] bg-[#090b10] p-3 text-xs font-mono text-slate-400 space-y-1.5">
              <div>Dataset ID: <span className="text-slate-200">{dataset?.datasetId ?? '—'}</span></div>
              <div>Random Seed: <span className="text-slate-200">{dataset?.baseSeed ?? parsedSeed}</span></div>
              <div>
                Scene Config:{' '}
                <span className="text-slate-200">
                  {dataset
                    ? `${dataset.sceneConfig.difficultyMode} · ${dataset.sceneConfig.density} · ${dataset.sceneConfig.width}x${dataset.sceneConfig.height} (${dataset.sceneConfig.pixelsPerMeter}px/m)`
                    : '—'}
                </span>
              </div>
              <div>
                Versions:{' '}
                <span className="text-slate-200">
                  ds {dataset?.datasetVersion ?? '2.0.0'} · gen {dataset?.generatorVersion ?? '2.0.0'} · qgen {dataset?.questionGenerationVersion ?? '2.0.0'} · oracle {dataset?.oracleVersion ?? '2.0.0'}
                </span>
              </div>
              <div>
                Model ID:{' '}
                <span className="text-slate-200">
                  {evaluation ? evaluation.reproducibility.modelIdentifier : selectedAdapterId}
                </span>
              </div>
              <div>
                Timestamp:{' '}
                <span className="text-slate-200">
                  {evaluation ? evaluation.reproducibility.timestamp : 'Run evaluation to record'}
                </span>
              </div>
              <div>Submission Package: <span className="text-cyan-300">visionbench-submission/</span></div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
