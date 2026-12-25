import { apiFetch } from '../shared/apiFetch';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BrainCircuit,
  CheckCircle2,
  Cloud,
  Copy,
  Globe,
  History,
  KeyRound,
  Radar,
  ShieldCheck,
} from 'lucide-react';
import {
  collection,
  doc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { sanitizeClientErrorMessage } from '../lib/piiRedaction';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import { useSentinel } from '../context/SentinelContext';
import {
  ASSET_LIFECYCLE_STATES,
  DISCOVERY_VERSION,
  canTransitionLifecycleState,
  deduplicateDiscoveredAssets,
  type AssetLifecycleState,
  type DiscoveredAssetRecord,
  type DiscoveryPrioritizationPlan,
  type DiscoveryRunRecord,
} from '../shared/discoveryEngine';

const STATE_COLOR_TEXT: Record<AssetLifecycleState, string> = {
  DISCOVERED: 'text-slate-300',
  RESEARCHING: 'text-cyan-300',
  OWNERSHIP_UNVERIFIED: 'text-amber-300',
  AUTHORIZATION_REQUIRED: 'text-amber-400',
  ELIGIBLE_FOR_ENROLLMENT: 'text-blue-300',
  ENROLLMENT_PENDING: 'text-indigo-300',
  ENROLLED: 'text-emerald-300',
  MONITORING: 'text-emerald-400',
  OFFLINE: 'text-red-300',
  REVOKED: 'text-red-400',
};

export const AutonomousDiscoveryView: React.FC = () => {
  const { firebaseUser, profile, recordAuditEvent, signInWithGoogle } = useGodWorkspace();
  const { agents: sentinelAgents } = useSentinel();

  const [assets, setAssets] = useState<DiscoveredAssetRecord[]>([]);
  const [runs, setRuns] = useState<DiscoveryRunRecord[]>([]);
  const [publicDomain, setPublicDomain] = useState<string>('');
  const [gcpProjectId, setGcpProjectId] = useState<string>('');
  const [gcpExplicitAuth, setGcpExplicitAuth] = useState<boolean>(false);

  const [runningPublic, setRunningPublic] = useState<boolean>(false);
  const [runningGcp, setRunningGcp] = useState<boolean>(false);
  const [runningPrioritize, setRunningPrioritize] = useState<boolean>(false);
  const [plan, setPlan] = useState<DiscoveryPrioritizationPlan | null>(null);
  const [lifecycleFilter, setLifecycleFilter] = useState<string>('all');
  const [searchText, setSearchText] = useState<string>('');
  const [issuedTokenBanner, setIssuedTokenBanner] = useState<{
    hostname: string;
    token: string;
  } | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err' | 'info'; text: string } | null>(
    null
  );

  // Real-time Firestore subscriptions for discovered assets & discovery run history
  useEffect(() => {
    if (!firebaseUser) {
      setAssets([]);
      setRuns([]);
      return;
    }

    const assetQuery = query(
      collection(db, 'users', firebaseUser.uid, 'discoveredAssets'),
      where('userId', '==', firebaseUser.uid),
      orderBy('updatedAt', 'desc')
    );

    const runQuery = query(
      collection(db, 'users', firebaseUser.uid, 'discoveryRuns'),
      where('userId', '==', firebaseUser.uid),
      orderBy('createdAt', 'desc')
    );

    const unsubAssets = onSnapshot(assetQuery, (snap) => {
      const list: DiscoveredAssetRecord[] = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: String(data.id || d.id),
          userId: String(data.userId || ''),
          hostname: String(data.hostname || ''),
          domain: String(data.domain || ''),
          category: (data.category as DiscoveredAssetRecord['category']) || 'server',
          lifecycleState: (data.lifecycleState as AssetLifecycleState) || 'OWNERSHIP_UNVERIFIED',
          publicDnsRecords: Array.isArray(data.publicDnsRecords) ? data.publicDnsRecords.map(String) : [],
          observedTechnologies: Array.isArray(data.observedTechnologies)
            ? data.observedTechnologies.map(String)
            : [],
          source: (data.source as DiscoveredAssetRecord['source']) || 'public_dns_ct',
          sourceProvenance: String(data.sourceProvenance || ''),
          confidenceScore: Number(data.confidenceScore ?? 70),
          confidenceExplanation: String(data.confidenceExplanation || ''),
          ownershipVerified: Boolean(data.ownershipVerified),
          deploymentAuthorized: Boolean(data.deploymentAuthorized),
          enrolledAgentId: String(data.enrolledAgentId || ''),
          heartbeatVerified: Boolean(data.heartbeatVerified),
          relationships: Array.isArray(data.relationships) ? data.relationships.map(String) : [],
          riskNotes: Array.isArray(data.riskNotes) ? data.riskNotes.map(String) : [],
          firstDiscoveredAt: String(data.firstDiscoveredAt || ''),
          lastSeenAt: String(data.lastSeenAt || ''),
          history: [],
        };
      });
      setAssets(list);
    },
    (err) => {
      const safeMsg = sanitizeClientErrorMessage(err);
      console.error('discoveredAssets listener error:', safeMsg);
      setFeedback({ type: 'err', text: `Firestore read error on discoveredAssets: ${safeMsg}` });
    });

    const unsubRuns = onSnapshot(runQuery, (snap) => {
      const list: DiscoveryRunRecord[] = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: String(data.id || d.id),
          userId: String(data.userId || ''),
          scopeTarget: String(data.scopeTarget || ''),
          scopeType: (data.scopeType as DiscoveryRunRecord['scopeType']) || 'public_domain',
          status: (data.status as DiscoveryRunRecord['status']) || 'completed',
          assetsDiscovered: Number(data.assetsDiscovered ?? 0),
          assetsDeduplicated: Number(data.assetsDeduplicated ?? 0),
          summary: String(data.summary || ''),
          startedAt: data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : '',
          completedAt: data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : '',
        };
      });
      setRuns(list);
    },
    (err) => {
      const safeMsg = sanitizeClientErrorMessage(err);
      console.error('discoveryRuns listener error:', safeMsg);
      setFeedback({ type: 'err', text: `Firestore read error on discoveryRuns: ${safeMsg}` });
    });

    return () => {
      unsubAssets();
      unsubRuns();
    };
  }, [firebaseUser]);

  // Cross-reference real Sentinel Fleet agents: ONLY mark ENROLLED/MONITORING if a live verified heartbeat exists
  const enrichedAssets = useMemo(() => {
    return assets.map((asset) => {
      const matchedAgent = sentinelAgents.find(
        (ag) =>
          ag.hostname.toLowerCase() === asset.hostname.toLowerCase() ||
          (asset.enrolledAgentId && ag.id === asset.enrolledAgentId)
      );
      if (matchedAgent && matchedAgent.lastHeartbeatAt) {
        const liveState: AssetLifecycleState =
          matchedAgent.status === 'revoked'
            ? 'REVOKED'
            : matchedAgent.status === 'offline'
              ? 'OFFLINE'
              : 'MONITORING';
        return {
          ...asset,
          enrolledAgentId: matchedAgent.id,
          heartbeatVerified: true,
          lifecycleState: liveState,
        };
      }
      return asset;
    });
  }, [assets, sentinelAgents]);

  const persistDiscoveredBatch = async (
    incoming: DiscoveredAssetRecord[],
    runMeta: {
      scopeTarget: string;
      scopeType: DiscoveryRunRecord['scopeType'];
      status: DiscoveryRunRecord['status'];
      summary: string;
    }
  ) => {
    const { merged, addedCount, deduplicatedCount } = deduplicateDiscoveredAssets(assets, incoming);

    if (!firebaseUser) {
      setAssets(merged);
      setRuns((prev) => [
        {
          id: `drun-${Date.now()}`,
          userId: 'preview',
          scopeTarget: runMeta.scopeTarget,
          scopeType: runMeta.scopeType,
          status: runMeta.status,
          assetsDiscovered: addedCount,
          assetsDeduplicated: deduplicatedCount,
          summary: runMeta.summary,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        },
        ...prev,
      ]);
      return { addedCount, deduplicatedCount };
    }

    for (const item of incoming) {
      const existing = assets.find((a) => a.id === item.id);
      const ref = doc(db, 'users', firebaseUser.uid, 'discoveredAssets', item.id);
      if (!existing) {
        await setDoc(ref, {
          id: item.id,
          userId: firebaseUser.uid,
          hostname: item.hostname.slice(0, 160),
          domain: item.domain.slice(0, 160),
          category: item.category,
          lifecycleState: item.lifecycleState,
          publicDnsRecords: item.publicDnsRecords.slice(0, 12),
          observedTechnologies: item.observedTechnologies.slice(0, 12),
          source: item.source,
          sourceProvenance: item.sourceProvenance.slice(0, 200),
          confidenceScore: item.confidenceScore,
          confidenceExplanation: item.confidenceExplanation.slice(0, 400),
          ownershipVerified: item.ownershipVerified,
          deploymentAuthorized: item.deploymentAuthorized,
          enrolledAgentId: item.enrolledAgentId,
          heartbeatVerified: item.heartbeatVerified,
          relationships: item.relationships.slice(0, 12),
          riskNotes: item.riskNotes.slice(0, 10),
          firstDiscoveredAt: item.firstDiscoveredAt,
          lastSeenAt: item.lastSeenAt,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, {
          publicDnsRecords: Array.from(
            new Set([...existing.publicDnsRecords, ...item.publicDnsRecords])
          ).slice(0, 12),
          observedTechnologies: Array.from(
            new Set([...existing.observedTechnologies, ...item.observedTechnologies])
          ).slice(0, 12),
          lastSeenAt: item.lastSeenAt,
          updatedAt: serverTimestamp(),
        });
      }
    }

    const runId = `drun-${Date.now()}`;
    await setDoc(doc(db, 'users', firebaseUser.uid, 'discoveryRuns', runId), {
      id: runId,
      userId: firebaseUser.uid,
      scopeTarget: runMeta.scopeTarget.slice(0, 180),
      scopeType: runMeta.scopeType,
      status: runMeta.status,
      assetsDiscovered: addedCount,
      assetsDeduplicated: deduplicatedCount,
      summary: runMeta.summary.slice(0, 600),
      createdAt: serverTimestamp(),
    });

    await recordAuditEvent({
      action: 'AUTONOMOUS_DISCOVERY_RUN',
      category: 'discovery',
      severity: 'info',
      summary: `${runMeta.scopeType} (${runMeta.scopeTarget}): +${addedCount} new, ${deduplicatedCount} deduplicated.`,
    });

    return { addedCount, deduplicatedCount };
  };

  const handlePublicDiscovery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firebaseUser) {
      setFeedback({ type: 'info', text: 'Sign in with Google to run live server-side DNS & Certificate Transparency discovery.' });
      return;
    }
    setFeedback(null);
    setRunningPublic(true);
    try {
      const idToken = await firebaseUser.getIdToken();
      const resp = await apiFetch('/api/discovery/public', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          domain: publicDomain,
          emergencyStop: profile.emergencyStop,
        }),
      });
      const data = (await resp.json()) as {
        assets?: DiscoveredAssetRecord[];
        summary?: string;
        rootDomain?: string;
        error?: string;
      };
      if (!resp.ok) throw new Error(data.error || `Discovery failed (${resp.status}).`);

      const stats = await persistDiscoveredBatch(data.assets || [], {
        scopeTarget: data.rootDomain || publicDomain,
        scopeType: 'public_domain',
        status: 'completed',
        summary: data.summary || `Completed public discovery for ${publicDomain}.`,
      });

      setFeedback({
        type: 'ok',
        text: `${data.summary} (+${stats.addedCount} added, ${stats.deduplicatedCount} deduplicated)`,
      });
      setPublicDomain('');
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Public asset discovery failed.',
      });
    } finally {
      setRunningPublic(false);
    }
  };

  const handleGcpDiscovery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firebaseUser) {
      setFeedback({ type: 'info', text: 'Sign in with Google to query authorized GCP Cloud Asset Inventory.' });
      return;
    }
    setFeedback(null);
    setRunningGcp(true);
    try {
      const idToken = await firebaseUser.getIdToken();
      const resp = await apiFetch('/api/discovery/gcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          projectId: gcpProjectId,
          explicitAuthorization: gcpExplicitAuth,
          emergencyStop: profile.emergencyStop,
        }),
      });
      const data = (await resp.json()) as {
        status?: 'completed' | 'authorization_required';
        assets?: DiscoveredAssetRecord[];
        message?: string;
        error?: string;
      };
      if (!resp.ok) throw new Error(data.error || `GCP discovery failed (${resp.status}).`);

      await persistDiscoveredBatch(data.assets || [], {
        scopeTarget: gcpProjectId,
        scopeType: 'gcp_project',
        status: data.status === 'completed' ? 'completed' : 'authorization_required',
        summary: data.message || `Checked GCP project ${gcpProjectId}.`,
      });

      setFeedback({
        type: data.status === 'completed' ? 'ok' : 'info',
        text: data.message || 'GCP connector check completed.',
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'GCP connector failed.',
      });
    } finally {
      setRunningGcp(false);
    }
  };

  const handlePrioritizeWithGemini = async () => {
    if (!firebaseUser || enrichedAssets.length === 0) return;
    setFeedback(null);
    setRunningPrioritize(true);
    try {
      const idToken = await firebaseUser.getIdToken();
      const resp = await apiFetch('/api/discovery/prioritize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          assets: enrichedAssets.slice(0, 20),
          emergencyStop: profile.emergencyStop,
        }),
      });
      const data = (await resp.json()) as { plan?: DiscoveryPrioritizationPlan; error?: string };
      if (!resp.ok || !data.plan) throw new Error(data.error || 'Prioritization failed.');
      setPlan(data.plan);
      setFeedback({ type: 'ok', text: 'Gemini Central Intelligence updated discovery priorities and risk graph.' });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Gemini prioritization failed.' });
    } finally {
      setRunningPrioritize(false);
    }
  };

  const handleUpdateVerification = async (
    asset: DiscoveredAssetRecord,
    nextOwnership: boolean,
    nextDeployment: boolean
  ) => {
    if (!firebaseUser) return;
    const nextState: AssetLifecycleState =
      nextOwnership && nextDeployment
        ? 'ELIGIBLE_FOR_ENROLLMENT'
        : nextOwnership
          ? 'AUTHORIZATION_REQUIRED'
          : 'OWNERSHIP_UNVERIFIED';

    const check = canTransitionLifecycleState({
      from: asset.lifecycleState,
      to: nextState,
      ownershipVerified: nextOwnership,
      deploymentAuthorized: nextDeployment,
      enrolledAgentId: asset.enrolledAgentId,
      heartbeatVerified: asset.heartbeatVerified,
    });
    if (!check.allowed) {
      setFeedback({ type: 'err', text: check.reason || 'Lifecycle transition blocked.' });
      return;
    }

    await updateDoc(doc(db, 'users', firebaseUser.uid, 'discoveredAssets', asset.id), {
      ownershipVerified: nextOwnership,
      deploymentAuthorized: nextDeployment,
      lifecycleState: nextState,
      updatedAt: serverTimestamp(),
    });
  };

  const handlePrepareEnrollment = async (asset: DiscoveredAssetRecord) => {
    if (!firebaseUser) return;
    setFeedback(null);
    try {
      const idToken = await firebaseUser.getIdToken();
      const resp = await apiFetch('/api/discovery/enroll-prepare', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          hostname: asset.hostname,
          ownershipVerified: asset.ownershipVerified,
          deploymentAuthorized: asset.deploymentAuthorized,
          osType: 'linux',
          region: 'asia-southeast1',
          emergencyStop: profile.emergencyStop,
        }),
      });
      const data = (await resp.json()) as {
        plainToken?: string;
        notice?: string;
        error?: string;
      };
      if (!resp.ok || !data.plainToken) {
        throw new Error(data.error || 'Could not issue Sentinel enrollment token.');
      }

      await updateDoc(doc(db, 'users', firebaseUser.uid, 'discoveredAssets', asset.id), {
        lifecycleState: 'ENROLLMENT_PENDING',
        updatedAt: serverTimestamp(),
      });

      setIssuedTokenBanner({ hostname: asset.hostname, token: data.plainToken });
      setFeedback({ type: 'ok', text: data.notice || 'Sentinel enrollment token issued.' });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Enrollment preparation failed.',
      });
    }
  };

  const filteredAssets = enrichedAssets.filter((a) => {
    if (lifecycleFilter !== 'all' && a.lifecycleState !== lifecycleFilter) return false;
    if (!searchText.trim()) return true;
    const q = searchText.toLowerCase();
    return (
      a.hostname.toLowerCase().includes(q) ||
      a.domain.toLowerCase().includes(q) ||
      a.category.toLowerCase().includes(q)
    );
  });

  const enrollmentQueue = enrichedAssets.filter((a) =>
    ['OWNERSHIP_UNVERIFIED', 'AUTHORIZATION_REQUIRED', 'ELIGIBLE_FOR_ENROLLMENT', 'ENROLLMENT_PENDING'].includes(
      a.lifecycleState
    )
  );
  const enrolledFleet = enrichedAssets.filter((a) =>
    ['ENROLLED', 'MONITORING'].includes(a.lifecycleState)
  );

  // Compute SVG map coordinates for up to 10 real discovered assets
  const mapNodes = enrichedAssets.slice(0, 10).map((asset, idx, arr) => {
    const angle = (idx / Math.max(1, arr.length)) * Math.PI * 2 - Math.PI / 2;
    return {
      asset,
      x: 320 + Math.cos(angle) * 195,
      y: 135 + Math.sin(angle) * 95,
    };
  });

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-mono text-slate-400">
            <Radar className="w-3.5 h-3.5 text-blue-400" />
            <span>Autonomous Discovery Engine v{DISCOVERY_VERSION} · Verified Ownership Guard</span>
          </div>
          <h1 className="text-2xl font-bold text-white tracking-tight">Autonomous Discovery</h1>
          <p className="text-sm text-slate-400 max-w-2xl">
            Continuously discover, classify, and deduplicate infrastructure within authorized public
            domains and connected cloud scopes. No synthetic assets are shown, and no asset becomes{' '}
            <code className="text-slate-300">ENROLLED</code> until cryptographic Sentinel
            enrollment and a verified heartbeat succeed.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handlePrioritizeWithGemini()}
          disabled={runningPrioritize || enrichedAssets.length === 0 || !firebaseUser}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <BrainCircuit className="w-4 h-4" />
          <span>{runningPrioritize ? 'Prioritizing...' : 'Prioritize with Gemini'}</span>
        </button>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { label: 'Discovered Assets', value: enrichedAssets.length, sub: 'Deduplicated inventory' },
          { label: 'Enrollment Queue', value: enrollmentQueue.length, sub: 'Awaiting owner/auth/heartbeat' },
          { label: 'Authorized Sentinel Fleet', value: enrolledFleet.length, sub: 'Verified live heartbeat' },
          { label: 'Discovery Runs', value: runs.length, sub: 'Recorded history' },
        ].map((kpi) => (
          <div
            key={kpi.label}
            className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-4 space-y-1"
          >
            <span className="text-xs text-slate-400">{kpi.label}</span>
            <p className="text-2xl font-bold text-white font-mono tabular-nums">{kpi.value}</p>
            <p className="text-[11px] text-slate-500">{kpi.sub}</p>
          </div>
        ))}
      </div>

      {feedback && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs flex items-center gap-2 ${
            feedback.type === 'ok'
              ? 'bg-emerald-950/30 border-emerald-500/30 text-emerald-200'
              : feedback.type === 'err'
                ? 'bg-red-950/30 border-red-500/30 text-red-200'
                : 'bg-blue-950/30 border-blue-500/30 text-blue-200'
          }`}
        >
          {feedback.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {issuedTokenBanner && (
        <div className="rounded-xl bg-indigo-950/35 border border-indigo-500/35 p-4 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-indigo-200">
              <KeyRound className="w-4 h-4" />
              <span>Single-Use Sentinel Enrollment Token for {issuedTokenBanner.hostname}</span>
            </div>
            <button
              type="button"
              onClick={() => navigator.clipboard?.writeText(issuedTokenBanner.token)}
              className="inline-flex items-center gap-1 text-xs text-indigo-300 hover:text-white cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>Copy Token</span>
            </button>
          </div>
          <p className="font-mono text-xs text-white bg-[#07090f] px-3 py-2 rounded-lg break-all">
            python3 sentinel-agent/sentinel_agent.py enroll --controller {window.location.origin}{' '}
            --token {issuedTokenBanner.token} --hostname {issuedTokenBanner.hostname}
          </p>
        </div>
      )}

      {/* Discovery Launchers (Public DNS/CT + Authorized GCP) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <form
          onSubmit={handlePublicDiscovery}
          className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-3"
        >
          <div className="flex items-center gap-2">
            <Globe className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-semibold text-white">Public Infrastructure Discovery</h2>
          </div>
          <p className="text-xs text-slate-400">
            Queries live public DNS, Certificate Transparency (<code className="text-slate-300">crt.sh</code>),
            and passive HTTPS headers within permitted public scope. Private/RFC1918 IPs are blocked.
          </p>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={publicDomain}
              onChange={(e) => setPublicDomain(e.target.value)}
              placeholder="e.g., example.org or cloudflare.com"
              aria-label="Permitted public domain"
              className="flex-1 px-3.5 py-2 text-xs bg-[#090b10] border border-white/[0.1] rounded-lg text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
            />
            <button
              type="submit"
              disabled={runningPublic || !publicDomain.trim()}
              className="px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {runningPublic ? 'Discovering...' : 'Discover Domain'}
            </button>
          </div>
        </form>

        <form
          onSubmit={handleGcpDiscovery}
          className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-3"
        >
          <div className="flex items-center gap-2">
            <Cloud className="w-4 h-4 text-cyan-400" />
            <h2 className="text-sm font-semibold text-white">Authorized GCP Asset Discovery</h2>
          </div>
          <p className="text-xs text-slate-400">
            Connects to GCP Cloud Asset Inventory using authorized read-only credentials (
            <code className="text-slate-300">roles/cloudasset.viewer</code>). Never returns fake VMs.
          </p>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={gcpProjectId}
              onChange={(e) => setGcpProjectId(e.target.value)}
              placeholder="Authorized GCP Project ID"
              aria-label="Authorized GCP Project ID"
              className="flex-1 px-3.5 py-2 text-xs bg-[#090b10] border border-white/[0.1] rounded-lg text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
            />
            <button
              type="submit"
              disabled={runningGcp || !gcpProjectId.trim() || !gcpExplicitAuth}
              className="px-4 py-2 text-xs font-semibold bg-white/[0.08] hover:bg-white/[0.14] text-white rounded-lg disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {runningGcp ? 'Querying...' : 'Scan GCP Scope'}
            </button>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={gcpExplicitAuth}
              onChange={(e) => setGcpExplicitAuth(e.target.checked)}
              className="rounded border-white/20 bg-[#090b10]"
            />
            <span>I confirm explicit authorization to inventory this GCP project.</span>
          </label>
        </form>
      </div>

      {/* Autonomous Discovery Map + Gemini Intelligence */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-7 rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">Autonomous Discovery Map</h2>
            <span className="text-xs font-mono text-slate-500">
              {mapNodes.length} plotted asset(s)
            </span>
          </div>

          <div className="rounded-lg bg-[#070a12] border border-white/[0.06] overflow-hidden">
            <svg viewBox="0 0 640 270" className="w-full h-64 block" role="img" aria-label="Autonomous discovery infrastructure map">
              {/* Central GOD Discovery Hub */}
              {mapNodes.map((n) => (
                <line
                  key={`edge-${n.asset.id}`}
                  x1={320}
                  y1={135}
                  x2={n.x}
                  y2={n.y}
                  stroke={n.asset.heartbeatVerified ? '#10b981' : '#334155'}
                  strokeDasharray={n.asset.heartbeatVerified ? undefined : '4 4'}
                  strokeWidth={1.25}
                />
              ))}

              <circle cx={320} cy={135} r={32} fill="#0f172a" stroke="#3b82f6" strokeWidth={2} />
              <text x={320} y={139} textAnchor="middle" fill="#e2e8f0" fontSize={10} fontFamily="monospace">
                GOD v0.7
              </text>

              {mapNodes.length === 0 ? (
                <text x={320} y={205} textAnchor="middle" fill="#64748b" fontSize={12}>
                  Run a public domain or authorized GCP discovery scan to map live infrastructure.
                </text>
              ) : (
                mapNodes.map((n) => (
                  <g key={n.asset.id}>
                    <circle
                      cx={n.x}
                      cy={n.y}
                      r={11}
                      fill="#0b1220"
                      stroke={
                        n.asset.heartbeatVerified
                          ? '#10b981'
                          : n.asset.ownershipVerified
                            ? '#60a5fa'
                            : '#f59e0b'
                      }
                      strokeWidth={1.8}
                    />
                    <text
                      x={n.x}
                      y={n.y + 23}
                      textAnchor="middle"
                      fill="#cbd5e1"
                      fontSize={9}
                      fontFamily="monospace"
                    >
                      {n.asset.hostname.slice(0, 22)}
                    </text>
                  </g>
                ))
              )}
            </svg>
          </div>
        </div>

        {/* Gemini Central Intelligence Panel */}
        <div className="lg:col-span-5 rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-3">
          <div className="flex items-center gap-2">
            <BrainCircuit className="w-4 h-4 text-purple-400" />
            <h2 className="text-sm font-semibold text-white">Central Intelligence &amp; Risks</h2>
          </div>

          {!plan ? (
            <p className="text-xs text-slate-400 leading-relaxed pt-2 border-t border-white/[0.06]">
              Discover real assets first, then click <strong>Prioritize with Gemini</strong> to
              correlate public evidence, map infrastructure relationships, and schedule recurring
              discovery within permitted scopes.
            </p>
          ) : (
            <div className="space-y-3 text-xs border-t border-white/[0.06] pt-3 max-h-60 overflow-y-auto">
              <p className="text-slate-300 leading-relaxed">{plan.summary}</p>
              <p className="font-mono text-blue-300">
                Recommended Cadence: {plan.recommendedCadence}
              </p>
              {plan.prioritizedTasks?.length > 0 && (
                <div className="space-y-1.5">
                  <span className="font-semibold text-slate-200">Prioritized Tasks</span>
                  {plan.prioritizedTasks.slice(0, 4).map((t, i) => (
                    <div key={i} className="p-2 rounded bg-[#090c14] border border-white/[0.05]">
                      <div className="font-mono text-white">
                        [{t.priority}] {t.assetHostname} ({t.confidenceScore}%)
                      </div>
                      <div className="text-slate-400">{t.recommendedAction}</div>
                    </div>
                  ))}
                </div>
              )}
              {plan.securityRisks?.length > 0 && (
                <div className="space-y-1.5">
                  <span className="font-semibold text-amber-300">Observed Security Risks</span>
                  {plan.securityRisks.slice(0, 3).map((r, i) => (
                    <div key={i} className="text-slate-300">
                      · <strong>{r.hostname}</strong> ({r.severity}): {r.finding}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Discovered Assets Table & Sentinel Auto-Enrollment Queue */}
      <section className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-semibold text-white">
              Asset Classification &amp; Sentinel Enrollment Queue ({filteredAssets.length})
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Search hostname, category..."
              aria-label="Search discovered assets"
              className="px-3 py-1.5 text-xs bg-[#090b10] border border-white/[0.1] rounded-lg text-white placeholder:text-slate-500"
            />
            <select
              aria-label="Filter by lifecycle state"
              value={lifecycleFilter}
              onChange={(e) => setLifecycleFilter(e.target.value)}
              className="px-2.5 py-1.5 text-xs bg-[#090b10] border border-white/[0.1] rounded-lg text-slate-200"
            >
              <option value="all">All 10 Lifecycle States</option>
              {ASSET_LIFECYCLE_STATES.map((st) => (
                <option key={st} value={st}>
                  {st}
                </option>
              ))}
            </select>
          </div>
        </div>

        {!firebaseUser && (
          <div className="text-xs text-blue-200 bg-blue-950/25 border border-blue-500/25 rounded-lg p-3 flex items-center justify-between gap-3">
            <span>Sign in with Google to persist discovered inventory and issue Sentinel enrollment tokens.</span>
            <button
              type="button"
              onClick={signInWithGoogle}
              className="px-3 py-1 bg-blue-600 text-white font-semibold rounded cursor-pointer"
            >
              Sign in
            </button>
          </div>
        )}

        {filteredAssets.length === 0 ? (
          <p className="text-xs text-slate-400 py-8 text-center border-t border-white/[0.06]">
            No discovered assets yet. Enter a permitted domain above to begin live discovery.
          </p>
        ) : (
          <div className="overflow-x-auto border-t border-white/[0.06]">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/[0.07] text-slate-500">
                  <th className="py-2.5 pr-3">Asset &amp; Provenance</th>
                  <th className="py-2.5 pr-3">Classification</th>
                  <th className="py-2.5 pr-3">Lifecycle State</th>
                  <th className="py-2.5 pr-3">Ownership &amp; Auth</th>
                  <th className="py-2.5 text-right">Sentinel Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {filteredAssets.map((asset) => (
                  <tr key={asset.id} className="hover:bg-white/[0.02]">
                    <td className="py-3 pr-3">
                      <div className="font-mono font-medium text-white">{asset.hostname}</div>
                      <div className="text-[11px] text-slate-400">
                        {asset.observedTechnologies.slice(0, 3).join(' · ') || asset.sourceProvenance}
                      </div>
                    </td>
                    <td className="py-3 pr-3 font-mono text-slate-300">
                      <div>{asset.category}</div>
                      <div className="text-[11px] text-slate-500 tabular-nums">
                        {asset.confidenceScore}% confidence
                      </div>
                    </td>
                    <td className="py-3 pr-3 font-mono">
                      <span className={STATE_COLOR_TEXT[asset.lifecycleState]}>
                        {asset.lifecycleState}
                      </span>
                      <div className="text-[11px] text-slate-500">
                        Heartbeat: {asset.heartbeatVerified ? 'Verified' : 'Unverified'}
                      </div>
                    </td>
                    <td className="py-3 pr-3">
                      <div className="flex flex-col gap-1">
                        <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={asset.ownershipVerified}
                            disabled={asset.heartbeatVerified}
                            onChange={(e) =>
                              void handleUpdateVerification(
                                asset,
                                e.target.checked,
                                e.target.checked ? asset.deploymentAuthorized : false
                              )
                            }
                          />
                          <span>Ownership Verified</span>
                        </label>
                        <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={asset.deploymentAuthorized}
                            disabled={!asset.ownershipVerified || asset.heartbeatVerified}
                            onChange={(e) =>
                              void handleUpdateVerification(
                                asset,
                                asset.ownershipVerified,
                                e.target.checked
                              )
                            }
                          />
                          <span>Deployment Authorized</span>
                        </label>
                      </div>
                    </td>
                    <td className="py-3 text-right">
                      {asset.heartbeatVerified ? (
                        <span className="font-mono text-emerald-400">Active Agent</span>
                      ) : (
                        <button
                          type="button"
                          disabled={!asset.ownershipVerified || !asset.deploymentAuthorized}
                          onClick={() => void handlePrepareEnrollment(asset)}
                          className="px-3 py-1.5 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg disabled:opacity-35 whitespace-nowrap cursor-pointer"
                        >
                          Issue Enroll Token
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Discovery History */}
      <section className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-3">
        <div className="flex items-center gap-2">
          <History className="w-4 h-4 text-slate-400" />
          <h2 className="text-sm font-semibold text-white">Discovery History ({runs.length})</h2>
        </div>
        {runs.length === 0 ? (
          <p className="text-xs text-slate-500">No discovery runs logged yet.</p>
        ) : (
          <div className="divide-y divide-white/[0.06] text-xs">
            {runs.slice(0, 10).map((run) => (
              <div key={run.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono text-white">{run.scopeTarget}</span>{' '}
                  <span className="text-slate-500">· {run.scopeType} · {run.status}</span>
                  <p className="text-slate-400 mt-0.5">{run.summary}</p>
                </div>
                <span className="font-mono text-slate-500 tabular-nums">
                  +{run.assetsDiscovered} new / {run.assetsDeduplicated} dedup
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
