import React, { useState } from 'react';
import {
  Activity,
  Ban,
  CheckCircle2,
  Lock,
  Save,
  ShieldCheck,
} from 'lucide-react';
import { useMultiAgent } from '../context/MultiAgentContext';
import { FUTURE_EXTERNAL_CONNECTORS } from '../shared/multiAgentLogic';
import type { ExternalConnectorId } from '../shared/multiAgentTypes';

export const IntegrationsView: React.FC = () => {
  const { connectors, saveConnectorPolicy, checkConnectorHealth, revokeConnector } =
    useMultiAgent();

  const [endpointDrafts, setEndpointDrafts] = useState<Record<string, string>>({});
  const [scopeDrafts, setScopeDrafts] = useState<Record<string, string>>({});
  const [feedbackById, setFeedbackById] = useState<
    Record<string, { kind: 'info' | 'error'; text: string }>
  >({});

  const getRecord = (id: ExternalConnectorId) =>
    connectors.find((c) => c.connectorId === id);

  const handleSavePolicy = async (connectorId: ExternalConnectorId) => {
    const rec = getRecord(connectorId);
    const endpointUrl =
      endpointDrafts[connectorId] !== undefined
        ? endpointDrafts[connectorId]
        : rec?.endpointUrl || '';
    const rawScopes =
      scopeDrafts[connectorId] !== undefined
        ? scopeDrafts[connectorId]
        : (rec?.scopeAllowlist || []).join(', ');
    const scopeAllowlist = rawScopes
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const res = await saveConnectorPolicy(connectorId, {
      endpointUrl,
      scopeAllowlist,
    });
    if (!res.ok) {
      setFeedbackById((prev) => ({
        ...prev,
        [connectorId]: { kind: 'error', text: res.error || 'Invalid connector policy.' },
      }));
    } else {
      setFeedbackById((prev) => ({
        ...prev,
        [connectorId]: {
          kind: 'info',
          text: 'Policy staged cleanly. Connector status remains NOT_CONNECTED until future deployment.',
        },
      }));
    }
  };

  const handleHealthProbe = async (connectorId: ExternalConnectorId) => {
    const res = await checkConnectorHealth(connectorId);
    setFeedbackById((prev) => ({
      ...prev,
      [connectorId]: { kind: 'info', text: res.summary },
    }));
  };

  const handleRevoke = async (connectorId: ExternalConnectorId) => {
    await revokeConnector(connectorId);
    setFeedbackById((prev) => ({
      ...prev,
      [connectorId]: {
        kind: 'info',
        text: 'Connector policy revoked. Outbound connection remains disabled.',
      },
    }));
  };

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-400">
          <span>GOD-X v0.8 Future Connector Architecture</span>
          <span aria-hidden="true">·</span>
          <span>0 Active External Nodes</span>
          <span aria-hidden="true">·</span>
          <span>Native-First Execution Active</span>
        </div>
        <h1 className="text-2xl font-bold text-white font-display">
          External Connectors &amp; Future Integrations
        </h1>
        <p className="text-sm text-slate-400 max-w-3xl leading-relaxed">
          Clean, security-hardened connector interfaces prepared for future infrastructure expansion
          (Kali Linux verification nodes, ARTEX pipelines, and GCP research workers). None of these
          external environments are deployed or connected in v0.8—all specialist intelligence runs
          natively inside GOD-X.
        </p>
      </div>

      {/* Zero-Trust Policy Banner */}
      <section className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-blue-400 shrink-0" />
            <span>Hardened Connector Security Invariants</span>
          </h2>
          <p className="text-xs text-slate-400 leading-relaxed">
            Unrestricted shell execution is permanently blocked across all connectors. Future
            integrations require mutual-TLS or signed OIDC/HMAC authentication, explicit scope
            allowlists, read-only defaults, and human approval before execution.
          </p>
        </div>
        <span className="text-xs font-mono text-amber-300 shrink-0">
          Status: All Connectors NOT_CONNECTED
        </span>
      </section>

      {/* Connector Cards */}
      <div className="space-y-6">
        {FUTURE_EXTERNAL_CONNECTORS.map((spec) => {
          const rec = getRecord(spec.id);
          const status = rec?.status || spec.defaultStatus;
          const endpointVal =
            endpointDrafts[spec.id] !== undefined
              ? endpointDrafts[spec.id]
              : rec?.endpointUrl || '';
          const scopeVal =
            scopeDrafts[spec.id] !== undefined
              ? scopeDrafts[spec.id]
              : (rec?.scopeAllowlist || []).join(', ');
          const feedback = feedbackById[spec.id];

          return (
            <article
              key={spec.id}
              className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-6 space-y-5"
            >
              <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                    <span
                      className={
                        status === 'REVOKED' ? 'text-red-400 font-semibold' : 'text-amber-300 font-semibold'
                      }
                    >
                      {status}
                    </span>
                    <span aria-hidden="true" className="text-slate-600">·</span>
                    <span className="text-slate-400">{spec.id}</span>
                  </div>
                  <h2 className="text-lg font-semibold text-white">{spec.name}</h2>
                  <p className="text-xs text-blue-400/90">{spec.subtitle}</p>
                  <p className="text-sm text-slate-400 leading-relaxed max-w-3xl pt-1">
                    {spec.description}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleHealthProbe(spec.id)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#121722] hover:bg-white/[0.08] border border-white/[0.1] text-slate-200 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Activity className="w-3.5 h-3.5 text-blue-400" />
                    <span>Run Health Check</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRevoke(spec.id)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#121722] hover:bg-red-950/40 border border-red-500/30 text-red-300 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Ban className="w-3.5 h-3.5" />
                    <span>Revoke Policy</span>
                  </button>
                </div>
              </div>

              {/* Protocol, Capabilities, and Permission Policy Grid */}
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 pt-4 border-t border-white/[0.07] text-xs">
                <div className="space-y-1.5">
                  <p className="font-semibold text-slate-200 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-slate-400" />
                    <span>Authentication Contract</span>
                  </p>
                  <p className="text-slate-400 leading-relaxed">{spec.authProtocol}</p>
                </div>

                <div className="space-y-1.5">
                  <p className="font-semibold text-slate-200">Capability Registry (Future)</p>
                  <ul className="space-y-1 text-slate-400">
                    {spec.capabilityRegistry.map((cap) => (
                      <li key={cap}>· {cap}</li>
                    ))}
                  </ul>
                </div>

                <div className="space-y-1.5">
                  <p className="font-semibold text-slate-200">Enforced Permission Policy</p>
                  <ul className="space-y-1 font-mono text-[11px] text-slate-400">
                    <li>· Unrestricted Shell: BLOCKED (false)</li>
                    <li>· Explicit Scope Required: YES</li>
                    <li>· Human Approval Required: YES</li>
                    <li>· Allowed Ops: {spec.permissionPolicy.allowedOperations.join(', ')}</li>
                  </ul>
                </div>
              </div>

              {/* Staged Policy Configuration Form */}
              <div className="grid grid-cols-1 md:grid-cols-12 gap-3 pt-4 border-t border-white/[0.07] items-end">
                <div className="md:col-span-5 space-y-1">
                  <label
                    htmlFor={`endpoint-${spec.id}`}
                    className="block text-xs font-medium text-slate-300"
                  >
                    {spec.authFields[0]?.label || 'HTTPS Endpoint URL (Staged)'}
                  </label>
                  <input
                    id={`endpoint-${spec.id}`}
                    type="url"
                    value={endpointVal}
                    onChange={(e) =>
                      setEndpointDrafts((prev) => ({ ...prev, [spec.id]: e.target.value }))
                    }
                    placeholder={spec.authFields[0]?.placeholder}
                    className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-xs font-mono text-white placeholder-slate-500"
                  />
                </div>

                <div className="md:col-span-5 space-y-1">
                  <label
                    htmlFor={`scope-${spec.id}`}
                    className="block text-xs font-medium text-slate-300"
                  >
                    Authorized Scope Allowlist (comma-separated)
                  </label>
                  <input
                    id={`scope-${spec.id}`}
                    type="text"
                    value={scopeVal}
                    onChange={(e) =>
                      setScopeDrafts((prev) => ({ ...prev, [spec.id]: e.target.value }))
                    }
                    placeholder="e.g., staging.example.com, 10.42.0.0/24"
                    className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-xs font-mono text-white placeholder-slate-500"
                  />
                </div>

                <div className="md:col-span-2">
                  <button
                    type="button"
                    onClick={() => handleSavePolicy(spec.id)}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg whitespace-nowrap cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>Stage Policy</span>
                  </button>
                </div>
              </div>

              {/* Latest Health Summary / Feedback */}
              <div className="text-xs text-slate-400 flex flex-wrap items-center justify-between gap-2 pt-1">
                <span
                  className={
                    feedback?.kind === 'error'
                      ? 'text-red-300'
                      : feedback
                        ? 'text-emerald-300 inline-flex items-center gap-1.5'
                        : 'text-slate-400'
                  }
                >
                  {feedback?.kind === 'info' && <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />}
                  <span>{feedback?.text || rec?.lastHealthSummary || spec.deploymentReadinessNote}</span>
                </span>
                {rec?.lastHealthCheckAt && (
                  <span className="font-mono text-[11px] text-slate-500">
                    Last checked: {new Date(rec.lastHealthCheckAt).toLocaleTimeString()}
                  </span>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
};
