import { apiFetch } from '../shared/apiFetch';
import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Compass,
  Download,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ServerCog,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Wrench,
  XCircle,
} from 'lucide-react';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import type {
  AutomationMode,
  AutomationPolicy,
  ConnectionType,
  DiagnosticReport,
  HealthReport,
  InstallationInventory,
  InstallationPlan,
  RemediationType,
  RepairPlan,
  ServerCapabilities,
  ServerPlatform,
  ServerTarget,
} from '../server/serverAdapters/adapterTypes';
import type {
  DependencyResolutionReport,
  EnvironmentScanResult,
  InstallationJobRecord,
} from '../server/installer/installerTypes';
import type { RepairAuditEntry, RepairJobRecord } from '../server/repair/repairTypes';

type ServerTabId = 'overview' | 'discovery' | 'installer' | 'repair' | 'automation';

const TABS: ReadonlyArray<{
  id: ServerTabId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'overview', label: 'Server Overview', icon: Activity },
  { id: 'discovery', label: 'Server Discovery', icon: Compass },
  { id: 'installer', label: 'Installation Center', icon: Download },
  { id: 'repair', label: 'AI Repair Center', icon: Wrench },
  { id: 'automation', label: 'Automation Center', icon: Sliders },
];

const SAFE_AUTO_ACTIONS: ReadonlyArray<{ type: RemediationType; label: string }> = [
  { type: 'create-directory', label: 'Create missing runtime/log directories' },
  { type: 'verify-dependency', label: 'Verify installed dependencies (read-only)' },
  { type: 'run-health-check', label: 'Retry /api/health verification probes' },
];

interface TargetStatusPayload {
  target: ServerTarget;
  capabilities: ServerCapabilities;
  inventory: InstallationInventory;
  health: HealthReport;
  policy: AutomationPolicy;
}

export const ServerIntelligenceView: React.FC = () => {
  const { firebaseUser, signInWithGoogle, profile } = useGodWorkspace();

  const [activeTab, setActiveTab] = useState<ServerTabId>('overview');
  const [targets, setTargets] = useState<ServerTarget[]>([]);
  const [selectedTargetId, setSelectedTargetId] = useState<string>('local-godx-host');
  const [pendingRepairsCount, setPendingRepairsCount] = useState<number>(0);
  const [targetStatus, setTargetStatus] = useState<TargetStatusPayload | null>(null);
  const [localHealthSnapshot, setLocalHealthSnapshot] = useState<{
    ok: boolean;
    status?: string;
    version?: string;
    bindHost?: string;
    port?: number;
  } | null>(null);

  // Installer state
  const [installScan, setInstallScan] = useState<EnvironmentScanResult | null>(null);
  const [installInventory, setInstallInventory] = useState<InstallationInventory | null>(null);
  const [installDeps, setInstallDeps] = useState<DependencyResolutionReport | null>(null);
  const [installPlan, setInstallPlan] = useState<InstallationPlan | null>(null);
  const [installApproved, setInstallApproved] = useState<boolean>(false);
  const [activeInstallJob, setActiveInstallJob] = useState<InstallationJobRecord | null>(null);

  // Repair state
  const [diagnosticReport, setDiagnosticReport] = useState<DiagnosticReport | null>(null);
  const [repairPlan, setRepairPlan] = useState<RepairPlan | null>(null);
  const [activeRepairJob, setActiveRepairJob] = useState<RepairJobRecord | null>(null);

  // Automation & Audit state
  const [policies, setPolicies] = useState<AutomationPolicy[]>([]);
  const [auditEntries, setAuditEntries] = useState<RepairAuditEntry[]>([]);

  // Discovery registration form
  const [regName, setRegName] = useState('');
  const [regPlatform, setRegPlatform] = useState<ServerPlatform>('linux');
  const [regConnection, setRegConnection] = useState<ConnectionType>('ssh');
  const [regHost, setRegHost] = useState('');
  const [regPort, setRegPort] = useState('22');
  const [regSshUser, setRegSshUser] = useState('godx');
  const [regCredRef, setRegCredRef] = useState('');
  const [regContainer, setRegContainer] = useState('');
  const [regAllowedPath, setRegAllowedPath] = useState('/opt/god-x');
  const [regAuthorized, setRegAuthorized] = useState(false);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null);

  const authorizedFetch = useCallback(
    async <T,>(url: string, init?: RequestInit): Promise<T> => {
      if (!firebaseUser) {
        throw new Error('Sign in with Google to access authenticated Server Intelligence APIs.');
      }
      const token = await firebaseUser.getIdToken();
      const res = await apiFetch(url, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...(init?.headers ?? {}),
        },
      });
      const data = (await res.json().catch(() => ({}))) as T & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || `Request failed (HTTP ${res.status})`);
      }
      return data;
    },
    [firebaseUser]
  );

  // Always check real public /api/health so even Preview Mode displays honest live server health
  const refreshLocalPublicHealth = useCallback(async () => {
    try {
      const res = await apiFetch('/api/health');
      if (res.ok) {
        const json = (await res.json()) as {
          ok: boolean;
          status?: string;
          version?: string;
          bindHost?: string;
          port?: number;
        };
        setLocalHealthSnapshot(json);
      } else {
        setLocalHealthSnapshot({ ok: false });
      }
    } catch {
      setLocalHealthSnapshot({ ok: false });
    }
  }, []);

  const loadAllServerData = useCallback(async () => {
    await refreshLocalPublicHealth();
    if (!firebaseUser) return;
    setBusyAction('refresh');
    setErrorBanner(null);
    try {
      const [targetsRes, policiesRes, auditRes] = await Promise.all([
        authorizedFetch<{
          targets: ServerTarget[];
          summary: { totalTargets: number; authorizedTargets: number; pendingRepairs: number };
        }>('/api/server-intelligence/targets'),
        authorizedFetch<{ policies: AutomationPolicy[] }>('/api/automation/policies'),
        authorizedFetch<{ entries: RepairAuditEntry[] }>('/api/repair/audit?limit=30'),
      ]);
      setTargets(targetsRes.targets);
      setPendingRepairsCount(targetsRes.summary.pendingRepairs);
      setPolicies(policiesRes.policies);
      setAuditEntries(auditRes.entries);

      const targetToInspect = targetsRes.targets.some((t) => t.id === selectedTargetId)
        ? selectedTargetId
        : targetsRes.targets[0]?.id;

      if (targetToInspect) {
        setSelectedTargetId(targetToInspect);
        const targetObj = targetsRes.targets.find((t) => t.id === targetToInspect);
        if (targetObj?.authorized) {
          const statusRes = await authorizedFetch<TargetStatusPayload>(
            `/api/server-intelligence/targets/${encodeURIComponent(targetToInspect)}/status`
          );
          setTargetStatus(statusRes);
        } else {
          setTargetStatus(null);
        }
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [authorizedFetch, firebaseUser, refreshLocalPublicHealth, selectedTargetId]);

  useEffect(() => {
    void loadAllServerData();
  }, [loadAllServerData]);

  const handleSelectTarget = async (targetId: string) => {
    setSelectedTargetId(targetId);
    setErrorBanner(null);
    setNoticeBanner(null);
    if (!firebaseUser) return;
    const t = targets.find((x) => x.id === targetId);
    if (!t?.authorized) {
      setTargetStatus(null);
      return;
    }
    setBusyAction('status');
    try {
      const statusRes = await authorizedFetch<TargetStatusPayload>(
        `/api/server-intelligence/targets/${encodeURIComponent(targetId)}/status`
      );
      setTargetStatus(statusRes);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRegisterTarget = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyAction('register');
    try {
      const payload = {
        name: regName.trim(),
        platform: regPlatform,
        connectionType: regConnection,
        authorized: regAuthorized,
        allowedPaths: regAllowedPath
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean),
        host: regHost.trim() || undefined,
        port: regPort.trim() ? Number.parseInt(regPort.trim(), 10) : undefined,
        sshUser: regSshUser.trim() || undefined,
        credentialRef: regCredRef.trim() || undefined,
        containerName: regContainer.trim() || undefined,
      };
      const res = await authorizedFetch<{ target: ServerTarget }>(
        '/api/server-intelligence/targets',
        { method: 'POST', body: JSON.stringify(payload) }
      );
      setNoticeBanner(`Registered target "${res.target.name}" (${res.target.id}).`);
      setRegName('');
      setRegHost('');
      setRegCredRef('');
      setRegContainer('');
      await loadAllServerData();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallerDetect = async () => {
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyAction('install-detect');
    try {
      const res = await authorizedFetch<{
        scan: EnvironmentScanResult;
        inventory: InstallationInventory;
        dependencies: DependencyResolutionReport;
      }>('/api/installer/detect', {
        method: 'POST',
        body: JSON.stringify({ targetId: selectedTargetId, application: 'god-x' }),
      });
      setInstallScan(res.scan);
      setInstallInventory(res.inventory);
      setInstallDeps(res.dependencies);
      setNoticeBanner(`Detected installation state: ${res.inventory.state}.`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallerPlan = async () => {
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyAction('install-plan');
    try {
      const res = await authorizedFetch<{
        plan: InstallationPlan;
        scan: EnvironmentScanResult;
        inventory: InstallationInventory;
        dependencies: DependencyResolutionReport;
      }>('/api/installer/plan', {
        method: 'POST',
        body: JSON.stringify({ targetId: selectedTargetId, application: 'god-x' }),
      });
      setInstallPlan(res.plan);
      setInstallScan(res.scan);
      setInstallInventory(res.inventory);
      setInstallDeps(res.dependencies);
      setInstallApproved(false);
      setNoticeBanner(
        res.plan.idempotentNoOp
          ? 'Application is already healthy — generated idempotent verification-only plan.'
          : `Generated ${res.plan.steps.length}-step installation plan (${res.plan.id}).`
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallerExecute = async () => {
    if (!installPlan) return;
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyAction('install-exec');
    try {
      const res = await authorizedFetch<{ job: InstallationJobRecord }>('/api/installer/execute', {
        method: 'POST',
        body: JSON.stringify({
          planId: installPlan.id,
          approved: installApproved,
        }),
      });
      setActiveInstallJob(res.job);
      setNoticeBanner(`Installation job ${res.job.id} finished with status: ${res.job.status}.`);
      await loadAllServerData();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallerRollback = async () => {
    if (!activeInstallJob) return;
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyAction('install-rollback');
    try {
      const res = await authorizedFetch<{ ok: boolean; job: InstallationJobRecord }>(
        `/api/installer/jobs/${encodeURIComponent(activeInstallJob.id)}/rollback`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      setActiveInstallJob(res.job);
      setNoticeBanner(`Rolled back installation job ${activeInstallJob.id}.`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRepairDiagnose = async () => {
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyAction('repair-diagnose');
    try {
      const res = await authorizedFetch<{ report: DiagnosticReport; plan: RepairPlan }>(
        '/api/repair/diagnose',
        {
          method: 'POST',
          body: JSON.stringify({ targetId: selectedTargetId, application: 'god-x' }),
        }
      );
      setDiagnosticReport(res.report);
      setRepairPlan(res.plan);
      setActiveRepairJob(null);
      setNoticeBanner(
        `Diagnosis completed (${res.plan.source}): ${res.plan.findings.length} finding(s), ${res.plan.actions.length} proposed action(s).`
      );
      await loadAllServerData();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleApproveRepairPlan = async () => {
    if (!repairPlan) return;
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyAction('repair-approve');
    try {
      const res = await authorizedFetch<{ plan: RepairPlan }>('/api/repair/approve', {
        method: 'POST',
        body: JSON.stringify({ planId: repairPlan.id }),
      });
      setRepairPlan(res.plan);
      setNoticeBanner(`Approved ${res.plan.approvedActionIds.length} action(s) in plan ${res.plan.id}.`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleExecuteRepairPlan = async () => {
    if (!repairPlan) return;
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyAction('repair-execute');
    try {
      const res = await authorizedFetch<{ job: RepairJobRecord }>('/api/repair/execute', {
        method: 'POST',
        body: JSON.stringify({ planId: repairPlan.id }),
      });
      setActiveRepairJob(res.job);
      setNoticeBanner(`Repair job ${res.job.id} completed with status: ${res.job.status}.`);
      await loadAllServerData();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRollbackRepairJob = async () => {
    if (!activeRepairJob) return;
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyAction('repair-rollback');
    try {
      const res = await authorizedFetch<{ ok: boolean; job: RepairJobRecord }>('/api/repair/rollback', {
        method: 'POST',
        body: JSON.stringify({ jobId: activeRepairJob.id }),
      });
      setActiveRepairJob(res.job);
      setNoticeBanner(`Rolled back repair job ${activeRepairJob.id}.`);
      await loadAllServerData();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdatePolicy = async (
    targetId: string,
    patch: Partial<{
      mode: AutomationMode;
      enabled: boolean;
      paused: boolean;
      allowedSafeActionTypes: RemediationType[];
    }>
  ) => {
    const current = policies.find((p) => p.targetId === targetId) ?? {
      targetId,
      mode: 'assisted-repair' as AutomationMode,
      enabled: true,
      paused: false,
      allowedSafeActionTypes: ['create-directory', 'verify-dependency', 'run-health-check'] as RemediationType[],
      updatedBy: 'system',
      updatedAtIso: new Date().toISOString(),
    };
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyAction('policy');
    try {
      const res = await authorizedFetch<{ policy: AutomationPolicy }>('/api/automation/policies', {
        method: 'PUT',
        body: JSON.stringify({
          targetId,
          mode: patch.mode ?? current.mode,
          enabled: patch.enabled ?? current.enabled,
          paused: patch.paused ?? current.paused,
          allowedSafeActionTypes: patch.allowedSafeActionTypes ?? current.allowedSafeActionTypes,
        }),
      });
      setPolicies((prev) => {
        const next = prev.filter((p) => p.targetId !== targetId);
        return [res.policy, ...next];
      });
      setNoticeBanner(`Updated automation policy for ${targetId}: ${res.policy.mode}.`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const activePolicy = policies.find((p) => p.targetId === selectedTargetId) ?? targetStatus?.policy ?? null;
  const authorizedCount = targets.filter((t) => t.authorized).length;
  const healthyServicesCount = targetStatus?.health.healthy ? 1 : localHealthSnapshot?.ok ? 1 : 0;
  const failedServicesCount =
    targetStatus && !targetStatus.health.healthy
      ? 1
      : localHealthSnapshot && !localHealthSnapshot.ok
        ? 1
        : 0;

  return (
    <div className="space-y-6 pb-10">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 text-xs font-mono text-cyan-400">
            <ServerCog className="w-3.5 h-3.5" />
            <span>GOD-X SERVER INTELLIGENCE · UNIVERSAL INSTALLER &amp; AI SELF-HEALING</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-white">
            Server Intelligence &amp; Repair Command
          </h1>
          <p className="text-sm text-slate-400 max-w-3xl">
            Inspect authorized local, SSH, and Docker targets, run idempotent installations, diagnose failures
            with evidence, and execute policy-gated repairs with transactional rollback.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {targets.length > 0 && (
            <select
              aria-label="Selected target server"
              value={selectedTargetId}
              onChange={(e) => void handleSelectTarget(e.target.value)}
              className="px-3 py-2 text-xs font-mono bg-[#0d121b] border border-white/[0.1] rounded-xl text-white focus:outline-none focus:border-cyan-400/50"
            >
              {targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} ({t.platform}/{t.connectionType})
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void loadAllServerData()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-[#0d121b] hover:bg-[#131b2b] border border-white/[0.1] text-slate-200 rounded-xl transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'refresh' ? 'animate-spin' : ''}`} />
            <span>Refresh Live State</span>
          </button>
        </div>
      </div>

      {/* Auth Gate Notice in Preview Mode */}
      {!firebaseUser && (
        <div className="rounded-xl bg-[#0d121b] border border-cyan-400/25 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <Lock className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5 text-xs">
              <p className="font-semibold text-white">
                Authenticated Operator Session Required for Live Server Control
              </p>
              <p className="text-slate-400">
                All target discovery, installation, diagnosis, repair, and rollback routes enforce Firebase
                ID token verification on the backend. Preview mode displays live public{' '}
                <code className="font-mono text-slate-300">/api/health</code> status only and never
                fabricates execution results.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void signInWithGoogle()}
            className="px-4 py-2 text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 text-[#041017] rounded-xl whitespace-nowrap shrink-0 cursor-pointer"
          >
            Sign in with Google
          </button>
        </div>
      )}

      {profile.emergencyStop && (
        <div
          role="alert"
          className="rounded-xl bg-red-950/35 border border-red-500/35 px-4 py-3 flex items-center gap-2.5 text-xs text-red-200"
        >
          <ShieldAlert className="w-4 h-4 text-red-400 shrink-0" />
          <span>
            Emergency Stop is active: all mutating installation, repair, rollback, and policy endpoints are
            locked fail-closed.
          </span>
        </div>
      )}

      {errorBanner && (
        <div
          role="alert"
          className="rounded-xl bg-red-950/30 border border-red-500/30 px-4 py-3 flex items-start gap-2.5 text-xs text-red-200"
        >
          <XCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <span>{errorBanner}</span>
        </div>
      )}

      {noticeBanner && (
        <div className="rounded-xl bg-emerald-950/25 border border-emerald-500/30 px-4 py-3 flex items-start gap-2.5 text-xs text-emerald-200">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <span>{noticeBanner}</span>
        </div>
      )}

      {/* Navigation Tabs */}
      <div
        role="tablist"
        aria-label="Server Intelligence sections"
        className="flex items-center gap-1.5 overflow-x-auto pb-1 border-b border-white/[0.07]"
      >
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-medium rounded-t-xl border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                active
                  ? 'border-cyan-400 text-white bg-white/[0.04]'
                  : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-white/[0.02]'
              }`}
            >
              <Icon className={`w-3.5 h-3.5 ${active ? 'text-cyan-400' : 'text-slate-500'}`} />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* TAB 1: SERVER OVERVIEW */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="p-4 rounded-xl bg-[#0d121b] border border-white/[0.08] space-y-1">
              <p className="text-[11px] text-slate-400">Connected Targets</p>
              <p className="text-2xl font-mono font-bold text-white tabular-nums">
                {firebaseUser ? targets.length : localHealthSnapshot ? 1 : 0}
              </p>
            </div>
            <div className="p-4 rounded-xl bg-[#0d121b] border border-white/[0.08] space-y-1">
              <p className="text-[11px] text-slate-400">Authorized Servers</p>
              <p className="text-2xl font-mono font-bold text-cyan-300 tabular-nums">
                {firebaseUser ? authorizedCount : 0}
              </p>
            </div>
            <div className="p-4 rounded-xl bg-[#0d121b] border border-white/[0.08] space-y-1">
              <p className="text-[11px] text-slate-400">Healthy Services</p>
              <p className="text-2xl font-mono font-bold text-emerald-400 tabular-nums">
                {healthyServicesCount}
              </p>
            </div>
            <div className="p-4 rounded-xl bg-[#0d121b] border border-white/[0.08] space-y-1">
              <p className="text-[11px] text-slate-400">Failed Services</p>
              <p className="text-2xl font-mono font-bold text-red-400 tabular-nums">
                {failedServicesCount}
              </p>
            </div>
            <div className="p-4 rounded-xl bg-[#0d121b] border border-white/[0.08] space-y-1">
              <p className="text-[11px] text-slate-400">Pending Repairs</p>
              <p className="text-2xl font-mono font-bold text-amber-300 tabular-nums">
                {pendingRepairsCount}
              </p>
            </div>
            <div className="p-4 rounded-xl bg-[#0d121b] border border-white/[0.08] space-y-1">
              <p className="text-[11px] text-slate-400">Install State</p>
              <p className="text-sm font-mono font-semibold text-white truncate pt-1">
                {targetStatus?.inventory.state ??
                  (localHealthSnapshot?.ok ? 'healthy (local)' : 'uninspected')}
              </p>
            </div>
          </div>

          {/* Live Health & Target Summary */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <section className="rounded-xl bg-[#0d121b] border border-white/[0.08] p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-white">Local GOD-X Runtime Health</h2>
                <span
                  className={`text-xs font-mono ${
                    localHealthSnapshot?.ok ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  {localHealthSnapshot?.ok ? 'HTTP 200 READY' : 'UNAVAILABLE'}
                </span>
              </div>
              <dl className="grid grid-cols-2 gap-3 text-xs font-mono">
                <div>
                  <dt className="text-slate-500">Endpoint</dt>
                  <dd className="text-slate-200">/api/health</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Bind Target</dt>
                  <dd className="text-slate-200">
                    {localHealthSnapshot?.bindHost ?? '127.0.0.1'}:
                    {localHealthSnapshot?.port ?? 3000}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Version</dt>
                  <dd className="text-slate-200">{localHealthSnapshot?.version ?? '—'}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Policy Mode</dt>
                  <dd className="text-cyan-300">{activePolicy?.mode ?? 'assisted-repair'}</dd>
                </div>
              </dl>
            </section>

            <section className="rounded-xl bg-[#0d121b] border border-white/[0.08] p-5 space-y-3">
              <h2 className="text-sm font-semibold text-white">Platform Adapter Matrix</h2>
              <div className="space-y-2 text-xs font-mono">
                {[
                  { name: 'Windows Local', status: 'Implemented (host verification required on Win10/11)', ok: true },
                  { name: 'Linux Local', status: 'Implemented & Verified', ok: true },
                  { name: 'macOS Local', status: 'Implemented (launchd/brew probing)', ok: true },
                  { name: 'Linux Remote SSH', status: 'Implemented (StrictHostKeyChecking=yes)', ok: true },
                  { name: 'Docker Containers', status: 'Implemented (non-privileged, Engine check)', ok: true },
                  { name: 'Kubernetes / Cloud', status: 'Interface Stub (not implemented yet)', ok: false },
                ].map((row) => (
                  <div key={row.name} className="flex items-center justify-between gap-2 py-1 border-b border-white/[0.05] last:border-0">
                    <span className="text-slate-200">{row.name}</span>
                    <span className={row.ok ? 'text-emerald-400' : 'text-slate-500'}>{row.status}</span>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>
      )}

      {/* TAB 2: SERVER DISCOVERY */}
      {activeTab === 'discovery' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <section className="lg:col-span-6 rounded-xl bg-[#0d121b] border border-white/[0.08] p-5 space-y-4">
            <div className="flex items-center gap-2">
              <Plus className="w-4 h-4 text-cyan-400" />
              <h2 className="text-sm font-semibold text-white">Register Authorized Server Target</h2>
            </div>
            <form onSubmit={handleRegisterTarget} className="space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1 block">
                  <span className="text-slate-400">Target Name</span>
                  <input
                    required
                    value={regName}
                    onChange={(e) => setRegName(e.target.value)}
                    placeholder="e.g., Staging Linux Node"
                    className="w-full px-3 py-2 bg-[#06090f] border border-white/[0.1] rounded-lg text-white"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="text-slate-400">Platform</span>
                  <select
                    value={regPlatform}
                    onChange={(e) => setRegPlatform(e.target.value as ServerPlatform)}
                    className="w-full px-3 py-2 bg-[#06090f] border border-white/[0.1] rounded-lg text-white"
                  >
                    <option value="windows">Windows</option>
                    <option value="linux">Linux</option>
                    <option value="macos">macOS</option>
                    <option value="docker">Docker</option>
                    <option value="kubernetes">Kubernetes (Future Stub)</option>
                  </select>
                </label>
                <label className="space-y-1 block">
                  <span className="text-slate-400">Connection Type</span>
                  <select
                    value={regConnection}
                    onChange={(e) => setRegConnection(e.target.value as ConnectionType)}
                    className="w-full px-3 py-2 bg-[#06090f] border border-white/[0.1] rounded-lg text-white"
                  >
                    <option value="local">Local</option>
                    <option value="ssh">SSH (Strict Host-Key)</option>
                    <option value="container">Docker Container</option>
                    <option value="future-cloud">Future Cloud Stub</option>
                  </select>
                </label>
                <label className="space-y-1 block">
                  <span className="text-slate-400">Allowed Paths (comma-separated)</span>
                  <input
                    required
                    value={regAllowedPath}
                    onChange={(e) => setRegAllowedPath(e.target.value)}
                    placeholder="/opt/god-x"
                    className="w-full px-3 py-2 font-mono bg-[#06090f] border border-white/[0.1] rounded-lg text-white"
                  />
                </label>
              </div>

              {regConnection === 'ssh' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <label className="space-y-1 block">
                    <span className="text-slate-400">SSH Host</span>
                    <input
                      value={regHost}
                      onChange={(e) => setRegHost(e.target.value)}
                      placeholder="10.0.1.25"
                      className="w-full px-3 py-2 font-mono bg-[#06090f] border border-white/[0.1] rounded-lg text-white"
                    />
                  </label>
                  <label className="space-y-1 block min-w-0">
                    <span className="text-slate-400">SSH User &amp; Port</span>
                    <div className="flex gap-2 min-w-0">
                      <input
                        value={regSshUser}
                        onChange={(e) => setRegSshUser(e.target.value)}
                        placeholder="godx"
                        className="flex-1 min-w-0 px-3 py-2 font-mono bg-[#06090f] border border-white/[0.1] rounded-lg text-white"
                      />
                      <input
                        value={regPort}
                        onChange={(e) => setRegPort(e.target.value)}
                        placeholder="22"
                        className="w-20 shrink-0 px-3 py-2 font-mono bg-[#06090f] border border-white/[0.1] rounded-lg text-white"
                      />
                    </div>
                  </label>
                  <label className="sm:col-span-2 space-y-1 block">
                    <span className="text-slate-400">Credential Reference (vault/KMS ref — never paste raw private keys)</span>
                    <input
                      value={regCredRef}
                      onChange={(e) => setRegCredRef(e.target.value)}
                      placeholder="vault://ssh/godx-staging-key"
                      className="w-full px-3 py-2 font-mono bg-[#06090f] border border-white/[0.1] rounded-lg text-white"
                    />
                  </label>
                </div>
              )}

              {regConnection === 'container' && (
                <label className="space-y-1 block">
                  <span className="text-slate-400">Container Name</span>
                  <input
                    value={regContainer}
                    onChange={(e) => setRegContainer(e.target.value)}
                    placeholder="godx-api"
                    className="w-full px-3 py-2 font-mono bg-[#06090f] border border-white/[0.1] rounded-lg text-white"
                  />
                </label>
              )}

              <label className="flex items-start gap-2 pt-1 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={regAuthorized}
                  onChange={(e) => setRegAuthorized(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I confirm explicit administrative authorization for GOD-X to inspect and manage this target within its declared allowedPaths.
                </span>
              </label>

              <button
                type="submit"
                disabled={!firebaseUser || busyAction !== null}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-[#041017] rounded-xl cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Register Target</span>
              </button>
            </form>
          </section>

          <section className="lg:col-span-6 rounded-xl bg-[#0d121b] border border-white/[0.08] p-5 space-y-4">
            <h2 className="text-sm font-semibold text-white">Discovered Capabilities &amp; Health</h2>
            {targetStatus ? (
              <div className="space-y-3 text-xs font-mono">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <span className="text-slate-500 block">Operating System</span>
                    <span className="text-white">{targetStatus.capabilities.os}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Architecture</span>
                    <span className="text-white">{targetStatus.capabilities.architecture}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Package Managers</span>
                    <span className="text-slate-200">
                      {targetStatus.capabilities.packageManagers.join(', ') || 'none detected'}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Service Managers</span>
                    <span className="text-slate-200">
                      {targetStatus.capabilities.serviceManagers.join(', ') || 'none'}
                    </span>
                  </div>
                </div>
                <div className="pt-2 border-t border-white/[0.07]">
                  <span className="text-slate-500 block mb-1">Detected Runtimes</span>
                  <div className="flex flex-wrap gap-3 text-slate-200">
                    {Object.entries(targetStatus.capabilities.runtimeVersions).map(([k, v]) => (
                      <span key={k}>
                        {k}: <strong className="text-cyan-300">{v}</strong>
                      </span>
                    ))}
                  </div>
                </div>
                {targetStatus.capabilities.runtimeWarnings &&
                  targetStatus.capabilities.runtimeWarnings.length > 0 && (
                    <div className="p-3 rounded-lg bg-amber-950/30 border border-amber-500/30 text-amber-200 space-y-1">
                      {targetStatus.capabilities.runtimeWarnings.map((w) => (
                        <p key={w}>{w}</p>
                      ))}
                    </div>
                  )}
              </div>
            ) : (
              <p className="text-xs text-slate-400">
                Sign in and select an authorized target to inspect live OS, runtime, port, and capability data.
              </p>
            )}
          </section>
        </div>
      )}

      {/* TAB 3: INSTALLATION CENTER */}
      {activeTab === 'installer' && (
        <div className="space-y-4">
          <div className="rounded-xl bg-[#0d121b] border border-white/[0.08] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-white">Idempotent Installation Workflow</h2>
                <p className="text-xs text-slate-400">
                  Detects existing installations first, preserves user configs, verifies SHA-256 checksums, and never blindly reinstalls healthy apps.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={!firebaseUser || busyAction !== null}
                  onClick={() => void handleInstallerDetect()}
                  className="px-3.5 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.1] disabled:opacity-40 text-white rounded-xl cursor-pointer"
                >
                  1. Detect Existing State
                </button>
                <button
                  type="button"
                  disabled={!firebaseUser || busyAction !== null}
                  onClick={() => void handleInstallerPlan()}
                  className="px-3.5 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded-xl cursor-pointer"
                >
                  2. Generate Plan
                </button>
              </div>
            </div>

            {installInventory && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-3 border-t border-white/[0.07] text-xs font-mono">
                <div>
                  <span className="text-slate-500 block">Installation State</span>
                  <span className="text-cyan-300 font-semibold">{installInventory.state}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">Install Path</span>
                  <span className="text-slate-200 break-all">{installInventory.installPath}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">Missing Dependencies</span>
                  <span className="text-slate-200">
                    {installDeps?.missingPackages.length
                      ? installDeps.missingPackages.join(', ')
                      : 'None (all verified)'}
                  </span>
                </div>
              </div>
            )}

            {installScan && installScan.warnings.length > 0 && (
              <div className="rounded-lg bg-amber-950/30 border border-amber-500/30 p-3 text-xs text-amber-200 space-y-1">
                {installScan.warnings.map((w) => (
                  <p key={w}>{w}</p>
                ))}
              </div>
            )}

            {installPlan && (
              <div className="pt-3 border-t border-white/[0.07] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-mono text-white">
                    Plan {installPlan.id} · {installPlan.idempotentNoOp ? 'No-Op Verification' : `${installPlan.steps.length} Step(s)`}
                  </span>
                  <span className="text-slate-400">
                    Preserves existing config: {installPlan.preservesExistingConfig ? 'Yes' : 'No'}
                  </span>
                </div>
                <ul className="space-y-1.5 text-xs font-mono">
                  {installPlan.steps.map((step) => (
                    <li
                      key={step.id}
                      className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#06090f] border border-white/[0.06]"
                    >
                      <span className="text-slate-200">
                        [{step.kind}] {step.description}
                      </span>
                      <span className="text-slate-400">{step.status ?? 'pending'}</span>
                    </li>
                  ))}
                </ul>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                  {installPlan.requiresApproval ? (
                    <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={installApproved}
                        onChange={(e) => setInstallApproved(e.target.checked)}
                      />
                      <span>Approve state-modifying installation steps</span>
                    </label>
                  ) : (
                    <span className="text-xs text-emerald-400">Read-only verification plan (no approval needed)</span>
                  )}

                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={
                        !firebaseUser ||
                        busyAction !== null ||
                        (installPlan.requiresApproval && !installApproved)
                      }
                      onClick={() => void handleInstallerExecute()}
                      className="px-4 py-2 text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-[#041017] rounded-xl cursor-pointer"
                    >
                      3. Execute Plan
                    </button>
                    {activeInstallJob && activeInstallJob.backupId && (
                      <button
                        type="button"
                        disabled={!firebaseUser || busyAction !== null}
                        onClick={() => void handleInstallerRollback()}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/30 rounded-xl cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Rollback Job</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {activeInstallJob && (
              <div className="pt-3 border-t border-white/[0.07] space-y-2 text-xs font-mono">
                <div className="flex items-center justify-between">
                  <span className="text-white">Job {activeInstallJob.id}</span>
                  <span
                    className={
                      activeInstallJob.status === 'completed'
                        ? 'text-emerald-400'
                        : activeInstallJob.status === 'failed'
                          ? 'text-red-400'
                          : 'text-amber-300'
                    }
                  >
                    {activeInstallJob.status.toUpperCase()}
                  </span>
                </div>
                <pre className="p-3 rounded-lg bg-[#06090f] border border-white/[0.06] text-slate-300 overflow-x-auto max-h-48 whitespace-pre-wrap">
                  {activeInstallJob.logs.join('\n')}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: AI REPAIR CENTER */}
      {activeTab === 'repair' && (
        <div className="space-y-4">
          <div className="rounded-xl bg-[#0d121b] border border-white/[0.08] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-white">AI Diagnosis &amp; Policy-Controlled Remediation</h2>
                <p className="text-xs text-slate-400">
                  AI proposes structured actions validated by the deterministic Repair Policy Engine — never executing arbitrary shell commands.
                </p>
              </div>
              <button
                type="button"
                disabled={!firebaseUser || busyAction !== null}
                onClick={() => void handleRepairDiagnose()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-[#041017] rounded-xl cursor-pointer"
              >
                <Wrench className="w-3.5 h-3.5" />
                <span>{busyAction === 'repair-diagnose' ? 'Diagnosing...' : 'Run Diagnosis & Repair Plan'}</span>
              </button>
            </div>

            {diagnosticReport && repairPlan && (
              <div className="space-y-4 pt-3 border-t border-white/[0.07]">
                {/* Explanation Summary */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                  <div className="p-3.5 rounded-lg bg-[#06090f] border border-white/[0.06] space-y-1.5">
                    <p className="font-mono text-[10px] text-slate-500 uppercase">Diagnosis ({repairPlan.source})</p>
                    <p className="font-semibold text-white">{repairPlan.explanation.whatFailed}</p>
                    <p className="text-slate-400">{repairPlan.explanation.whyItFailed}</p>
                  </div>
                  <div className="p-3.5 rounded-lg bg-[#06090f] border border-white/[0.06] space-y-1.5">
                    <p className="font-mono text-[10px] text-slate-500 uppercase">Expected Recovery</p>
                    <p className="text-slate-200">{repairPlan.explanation.expectedResult}</p>
                    <p className="text-slate-400">
                      Reversible: {repairPlan.explanation.reversible ? 'Yes' : 'Partially / Requires Review'}
                    </p>
                  </div>
                </div>

                {/* Diagnostic Findings */}
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold text-slate-300">
                    Diagnostic Findings ({repairPlan.findings.length})
                  </h3>
                  {repairPlan.findings.length === 0 ? (
                    <p className="text-xs text-emerald-400 font-mono">
                      No critical or warning findings detected on this target.
                    </p>
                  ) : (
                    repairPlan.findings.map((finding) => (
                      <div
                        key={finding.id}
                        className="p-3 rounded-lg bg-[#06090f] border border-white/[0.06] space-y-1 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-white">{finding.title}</span>
                          <span className="font-mono text-[11px] text-amber-300">
                            {finding.severity.toUpperCase()} · {Math.round(finding.confidence * 100)}% conf
                          </span>
                        </div>
                        <p className="text-slate-400">{finding.probableCause}</p>
                        {finding.evidence.length > 0 && (
                          <p className="font-mono text-[11px] text-slate-500">
                            Evidence: {finding.evidence.join(' | ')}
                          </p>
                        )}
                      </div>
                    ))
                  )}
                </div>

                {/* Proposed Structured Actions + Approval Controls */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-slate-300">
                      Proposed Actions ({repairPlan.actions.length})
                    </h3>
                    <div className="flex flex-wrap gap-2">
                      {repairPlan.actions.length > 0 && (
                        <>
                          <button
                            type="button"
                            disabled={!firebaseUser || busyAction !== null}
                            onClick={() => void handleApproveRepairPlan()}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 border border-emerald-500/30 rounded-lg cursor-pointer"
                          >
                            <ShieldCheck className="w-3.5 h-3.5" />
                            <span>Approve Actions ({repairPlan.approvedActionIds.length}/{repairPlan.actions.length})</span>
                          </button>
                          <button
                            type="button"
                            disabled={!firebaseUser || busyAction !== null}
                            onClick={() => void handleExecuteRepairPlan()}
                            className="px-3.5 py-1.5 text-xs font-semibold bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded-lg cursor-pointer"
                          >
                            Execute Approved Plan
                          </button>
                        </>
                      )}
                      {activeRepairJob && activeRepairJob.backupId && (
                        <button
                          type="button"
                          disabled={!firebaseUser || busyAction !== null}
                          onClick={() => void handleRollbackRepairJob()}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/30 rounded-lg cursor-pointer"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Rollback Repair</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {repairPlan.actions.map((act) => {
                    const approved = repairPlan.approvedActionIds.includes(act.id);
                    return (
                      <div
                        key={act.id}
                        className="p-3 rounded-lg bg-[#06090f] border border-white/[0.06] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="space-y-0.5">
                          <p className="font-mono text-white">
                            [{act.type}] {act.description}
                          </p>
                          <p className="text-slate-400">{act.reason}</p>
                        </div>
                        <div className="flex items-center gap-2 font-mono text-[11px] shrink-0">
                          <span className="text-amber-300">RISK:{act.risk.toUpperCase()}</span>
                          <span className={approved ? 'text-emerald-400' : 'text-slate-500'}>
                            {approved ? 'APPROVED' : act.requiresApproval ? 'AWAITING APPROVAL' : 'SAFE'}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Execution & Independent Verification Result */}
                {activeRepairJob && (
                  <div className="p-4 rounded-lg bg-[#06090f] border border-white/[0.08] space-y-2 text-xs font-mono">
                    <div className="flex items-center justify-between">
                      <span className="text-white">Repair Job {activeRepairJob.id}</span>
                      <span
                        className={
                          activeRepairJob.status === 'verified'
                            ? 'text-emerald-400 font-semibold'
                            : activeRepairJob.status === 'rolled-back'
                              ? 'text-amber-300'
                              : 'text-red-400 font-semibold'
                        }
                      >
                        {activeRepairJob.status.toUpperCase()}
                      </span>
                    </div>
                    {activeRepairJob.verification && (
                      <p className="text-slate-300">{activeRepairJob.verification.summary}</p>
                    )}
                    {activeRepairJob.error && (
                      <p className="text-red-300 flex items-center gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>{activeRepairJob.error}</span>
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 5: AUTOMATION CENTER */}
      {activeTab === 'automation' && (
        <div className="space-y-6">
          <section className="rounded-xl bg-[#0d121b] border border-white/[0.08] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-white">Self-Healing Automation Policy ({selectedTargetId})</h2>
                <p className="text-xs text-slate-400">
                  Destructive, system-wide, permission, firewall, and production restart actions ALWAYS require explicit human approval.
                </p>
              </div>
              {activePolicy && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={!firebaseUser || busyAction !== null}
                    onClick={() =>
                      void handleUpdatePolicy(selectedTargetId, { paused: !activePolicy.paused })
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.1] text-white rounded-lg cursor-pointer"
                  >
                    {activePolicy.paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                    <span>{activePolicy.paused ? 'Resume Policy' : 'Pause Policy'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={!firebaseUser || busyAction !== null}
                    onClick={() =>
                      void handleUpdatePolicy(selectedTargetId, { enabled: !activePolicy.enabled })
                    }
                    className="px-3 py-1.5 text-xs font-medium bg-red-500/15 hover:bg-red-500/25 text-red-200 border border-red-500/30 rounded-lg cursor-pointer"
                  >
                    {activePolicy.enabled ? 'Disable Automation' : 'Enable Automation'}
                  </button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {(
                [
                  {
                    mode: 'diagnose-only',
                    title: 'Mode 1 — Diagnose Only',
                    desc: 'AI scans targets, identifies root causes, and creates reports. Zero changes permitted.',
                  },
                  {
                    mode: 'assisted-repair',
                    title: 'Mode 2 — Assisted Repair',
                    desc: 'AI proposes structured fixes and requires explicit operator approval before any modification.',
                  },
                  {
                    mode: 'approved-safe-auto-repair',
                    title: 'Mode 3 — Approved Safe Auto-Repair',
                    desc: 'Permits only explicitly checked low-risk reversible actions; high-impact changes stay approval-gated.',
                  },
                ] as const
              ).map((item) => {
                const selected = (activePolicy?.mode ?? 'assisted-repair') === item.mode;
                return (
                  <button
                    key={item.mode}
                    type="button"
                    disabled={!firebaseUser || busyAction !== null}
                    onClick={() => void handleUpdatePolicy(selectedTargetId, { mode: item.mode })}
                    className={`text-left p-4 rounded-xl border transition-colors cursor-pointer disabled:opacity-50 ${
                      selected
                        ? 'bg-cyan-400/10 border-cyan-400/40 text-white'
                        : 'bg-[#06090f] border-white/[0.07] text-slate-300 hover:border-white/[0.18]'
                    }`}
                  >
                    <p className="text-xs font-semibold">{item.title}</p>
                    <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">{item.desc}</p>
                  </button>
                );
              })}
            </div>

            {activePolicy?.mode === 'approved-safe-auto-repair' && (
              <div className="pt-3 border-t border-white/[0.07] space-y-2">
                <p className="text-xs font-semibold text-slate-300">
                  Explicitly Eligible Low-Risk Reversible Actions
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {SAFE_AUTO_ACTIONS.map((safeAct) => {
                    const checked = activePolicy.allowedSafeActionTypes.includes(safeAct.type);
                    return (
                      <label
                        key={safeAct.type}
                        className="flex items-start gap-2 p-2.5 rounded-lg bg-[#06090f] border border-white/[0.06] text-xs text-slate-300 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const next = e.target.checked
                              ? Array.from(new Set([...activePolicy.allowedSafeActionTypes, safeAct.type]))
                              : activePolicy.allowedSafeActionTypes.filter((t) => t !== safeAct.type);
                            void handleUpdatePolicy(selectedTargetId, {
                              allowedSafeActionTypes: next,
                            });
                          }}
                          className="mt-0.5"
                        />
                        <span>{safeAct.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* Structured Redacted Audit Trail */}
          <section className="rounded-xl bg-[#0d121b] border border-white/[0.08] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">Repair &amp; Automation Audit History</h2>
              <span className="text-xs font-mono text-slate-400">{auditEntries.length} entry(s)</span>
            </div>
            {auditEntries.length === 0 ? (
              <p className="text-xs text-slate-400">
                No installation or repair audit entries recorded yet for this session.
              </p>
            ) : (
              <div className="space-y-2">
                {auditEntries.map((entry) => (
                  <div
                    key={entry.id}
                    className="p-3 rounded-lg bg-[#06090f] border border-white/[0.06] text-xs font-mono space-y-1"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-white font-semibold">
                        [{entry.finalOutcome.toUpperCase()}] {entry.detectedIssue}
                      </span>
                      <span className="text-slate-500">
                        {entry.targetId} · {new Date(entry.finishedAtIso).toLocaleString()}
                      </span>
                    </div>
                    <p className="text-slate-400">
                      Actor: {entry.actor} · Approval: {entry.approvalDecision} · Rollback: {entry.rollbackStatus}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};
