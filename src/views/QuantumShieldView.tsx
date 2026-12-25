import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileSignature,
  KeyRound,
  Lock,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Terminal,
} from 'lucide-react';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import type {
  QuantumShieldPublicHealth,
  QuantumShieldStatusSnapshot,
  ShieldAuditRecord,
} from '../shared/quantumShieldTypes';

interface VerificationOutput {
  kind: 'envelope' | 'ml_kem' | 'agent_sig' | 'release_sig';
  title: string;
  passed: boolean;
  lines: string[];
  timestamp: string;
}

type AuditFilter = 'all' | 'failed' | 'auth_replay';

export const QuantumShieldView: React.FC = () => {
  const { firebaseUser, signInWithGoogle, recordAuditEvent } = useGodWorkspace();

  const [snapshot, setSnapshot] = useState<QuantumShieldStatusSnapshot | null>(null);
  const [publicHealth, setPublicHealth] = useState<QuantumShieldPublicHealth | null>(null);
  const [adminTelemetryRestricted, setAdminTelemetryRestricted] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null
  );
  const [lastVerification, setLastVerification] = useState<VerificationOutput | null>(null);

  const [rotationReason, setRotationReason] = useState<string>('Scheduled 90-day rotation check');
  const [envelopeSampleText, setEnvelopeSampleText] = useState<string>(
    'GOD-X classified incident telemetry record'
  );
  const [releaseVersionInput, setReleaseVersionInput] = useState<string>(
    'god-x-v1.0.0-quantum-shield'
  );
  const [auditFilter, setAuditFilter] = useState<AuditFilter>('all');

  const fetchSnapshot = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      if (!firebaseUser) {
        setPublicHealth(null);
        setSnapshot(null);
        setAdminTelemetryRestricted(true);
        return;
      }
      const idToken = await firebaseUser.getIdToken();
      const authHeaders = { Authorization: `Bearer ${idToken}` };
      const healthResp = await fetch('/api/quantum-shield/health', { headers: authHeaders });
      const healthData = (await healthResp.json()) as QuantumShieldPublicHealth;
      if (!healthResp.ok) {
        throw new Error(`Quantum Shield health check failed (HTTP ${healthResp.status}).`);
      }
      setPublicHealth(healthData);

      {
        const statusResp = await fetch('/api/quantum-shield/status', {
          headers: authHeaders,
        });
        if (statusResp.ok) {
          const data = (await statusResp.json()) as QuantumShieldStatusSnapshot;
          setSnapshot(data);
          setAdminTelemetryRestricted(false);
          return;
        }
        if (statusResp.status === 401 || statusResp.status === 403) {
          setSnapshot(null);
          setAdminTelemetryRestricted(true);
          return;
        }
        throw new Error(`Quantum Shield status check failed (HTTP ${statusResp.status}).`);
      }

      setSnapshot(null);
      setAdminTelemetryRestricted(true);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Unable to reach Quantum Shield backend endpoint.'
      );
    } finally {
      setLoading(false);
    }
  }, [firebaseUser]);

  useEffect(() => {
    void fetchSnapshot();
  }, [fetchSnapshot]);

  const callAuthenticatedEndpoint = async <T extends { snapshot?: QuantumShieldStatusSnapshot }>(
    actionId: string,
    path: string,
    body: Record<string, unknown>
  ): Promise<T | null> => {
    if (!firebaseUser) {
      setStatusBanner({
        type: 'err',
        text: 'Sign in with Google to run authenticated cryptographic key operations and live verification proofs.',
      });
      return null;
    }

    setBusyAction(actionId);
    setStatusBanner(null);
    try {
      const idToken = await firebaseUser.getIdToken();
      const resp = await fetch(path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(body),
      });
      const data = (await resp.json()) as T & { error?: string };
      if (!resp.ok) {
        throw new Error(data.error || `Request failed (HTTP ${resp.status}).`);
      }
      if (data.snapshot) {
        setSnapshot(data.snapshot);
      }
      return data;
    } catch (err) {
      setStatusBanner({
        type: 'err',
        text: err instanceof Error ? err.message : 'Quantum Shield operation failed.',
      });
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const handleRotateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await callAuthenticatedEndpoint<{
      ok: boolean;
      newKey: { version: number; keyId: string };
      snapshot: QuantumShieldStatusSnapshot;
    }>('rotate_key', '/api/quantum-shield/keys/rotate', { reason: rotationReason });

    if (res?.ok) {
      setStatusBanner({
        type: 'ok',
        text: `Rotated active AES-256-GCM key to v${res.newKey.version} (${res.newKey.keyId}). Previous active key moved to decrypt_only for historical recovery.`,
      });
      await recordAuditEvent({
        action: 'QUANTUM_SHIELD_KEY_ROTATED',
        category: 'security',
        severity: 'warning',
        summary: `Rotated active key to v${res.newKey.version} (${res.newKey.keyId}).`,
      });
    }
  };

  const handleRevokeKey = async (version: number) => {
    const res = await callAuthenticatedEndpoint<{
      ok: boolean;
      revoked: { version: number; keyId: string };
      snapshot: QuantumShieldStatusSnapshot;
    }>(`revoke_key_${version}`, '/api/quantum-shield/keys/revoke', {
      version,
      reason: `Operator emergency revocation of key version v${version}`,
    });

    if (res?.ok) {
      setStatusBanner({
        type: 'ok',
        text: `Emergency revoked key v${res.revoked.version}. Decryption under v${res.revoked.version} is now blocked; active encryption continues on v${res.snapshot.cryptography.keyManagement.activeKeyVersion}.`,
      });
      await recordAuditEvent({
        action: 'QUANTUM_SHIELD_KEY_REVOKED',
        category: 'security',
        severity: 'critical',
        summary: `Emergency revoked encryption key version v${res.revoked.version}.`,
      });
    }
  };

  const handleVerifyEnvelope = async () => {
    const res = await callAuthenticatedEndpoint<{
      ok: boolean;
      roundTripMatched: boolean;
      tamperRejected: boolean;
      envelopeSummary: {
        algorithm: string;
        kdf: string;
        kmsMode: string;
        keyVersion: number;
        keyId: string;
        domain: string;
        ciphertextBytes: number;
        aadSha384Prefix: string;
      };
      snapshot: QuantumShieldStatusSnapshot;
    }>('verify_envelope', '/api/quantum-shield/crypto/envelope-verify', {
      sampleText: envelopeSampleText,
      domain: 'workspace-verification',
    });

    if (res?.ok) {
      const passed = res.roundTripMatched && res.tamperRejected;
      setLastVerification({
        kind: 'envelope',
        title: 'AES-256-GCM + HKDF-SHA-384 Envelope Verification',
        passed,
        timestamp: new Date().toISOString(),
        lines: [
          `Cipher: ${res.envelopeSummary.algorithm} · KDF: ${res.envelopeSummary.kdf} · Mode: ${res.envelopeSummary.kmsMode}`,
          `Key: v${res.envelopeSummary.keyVersion} (${res.envelopeSummary.keyId}) · Ciphertext: ${res.envelopeSummary.ciphertextBytes} bytes`,
          `AAD SHA-384 Prefix: ${res.envelopeSummary.aadSha384Prefix}...`,
          `Round-trip Decryption Matched: ${res.roundTripMatched ? 'YES' : 'NO'} · Altered AAD Tamper Rejected: ${res.tamperRejected ? 'YES' : 'NO'}`,
        ],
      });
      setStatusBanner({
        type: passed ? 'ok' : 'err',
        text: passed
          ? 'AES-256-GCM authenticated envelope encryption, decryption, and AAD tamper rejection verified.'
          : 'Envelope verification check reported a mismatch.',
      });
    }
  };

  const handleRunMlKemTest = async () => {
    const res = await callAuthenticatedEndpoint<{
      ok: boolean;
      result: {
        algorithm: string;
        standard: string;
        publicKeyBytes: number;
        ciphertextBytes: number;
        sharedSecretBytes: number;
        sharedSecretsMatch: boolean;
        sessionKeysMatch: boolean;
        derivedSessionFingerprintSha384: string;
      };
      snapshot: QuantumShieldStatusSnapshot;
    }>('ml_kem_test', '/api/quantum-shield/crypto/ml-kem-test', {
      domain: 'pq-session-establishment',
    });

    if (res?.ok) {
      const passed = res.result.sharedSecretsMatch && res.result.sessionKeysMatch;
      setLastVerification({
        kind: 'ml_kem',
        title: 'ML-KEM-768 (NIST FIPS 203) Post-Quantum Key Establishment',
        passed,
        timestamp: new Date().toISOString(),
        lines: [
          `Algorithm: ${res.result.algorithm} (${res.result.standard})`,
          `Public Key: ${res.result.publicKeyBytes} B · Ciphertext: ${res.result.ciphertextBytes} B · Shared Secret: ${res.result.sharedSecretBytes} B`,
          `Encapsulation == Decapsulation: ${res.result.sharedSecretsMatch ? 'YES' : 'NO'} · HKDF-SHA-384 Session Keys Match: ${res.result.sessionKeysMatch ? 'YES' : 'NO'}`,
          `Session Key SHA-384 Fingerprint: ${res.result.derivedSessionFingerprintSha384.slice(0, 32)}...`,
        ],
      });
      setStatusBanner({
        type: passed ? 'ok' : 'err',
        text: passed
          ? 'ML-KEM-768 encapsulation/decapsulation and HKDF-SHA-384 session derivation verified.'
          : 'ML-KEM-768 key establishment check failed.',
      });
    }
  };

  const handleVerifyAgentSignature = async (agentId: string) => {
    const res = await callAuthenticatedEndpoint<{
      ok: boolean;
      agentId: string;
      keyId: string;
      messageId: string;
      algorithm: string;
      signatureBytes: number;
      firstVerificationPassed: boolean;
      replayBlocked: boolean;
      replayReason?: string;
      tamperRejected: boolean | null;
      snapshot: QuantumShieldStatusSnapshot;
    }>(`agent_verify_${agentId}`, '/api/quantum-shield/agents/sign-verify', {
      agentId,
      testTamper: true,
    });

    if (res?.ok) {
      const passed =
        res.firstVerificationPassed && res.replayBlocked && res.tamperRejected === true;
      setLastVerification({
        kind: 'agent_sig',
        title: `ML-DSA-65 Agent Signature & Replay Proof (${res.agentId})`,
        passed,
        timestamp: new Date().toISOString(),
        lines: [
          `Signer: ${res.agentId} · Key ID: ${res.keyId} · Signature: ${res.signatureBytes} bytes (${res.algorithm})`,
          `Message ID: ${res.messageId}`,
          `1st Signature Verify: ${res.firstVerificationPassed ? 'PASSED' : 'FAILED'} · Duplicate Replay Blocked: ${res.replayBlocked ? 'YES' : 'NO'} · Payload Tamper Rejected: ${res.tamperRejected ? 'YES' : 'NO'}`,
        ],
      });
      setStatusBanner({
        type: passed ? 'ok' : 'err',
        text: passed
          ? `Verified ML-DSA-65 signature, anti-replay rejection, and tamper rejection for ${res.agentId}.`
          : `Signature check failed for ${res.agentId}.`,
      });
    }
  };

  const handleRevokeAgent = async (agentId: string) => {
    const res = await callAuthenticatedEndpoint<{
      ok: boolean;
      snapshot: QuantumShieldStatusSnapshot;
    }>(`agent_revoke_${agentId}`, '/api/quantum-shield/agents/revoke', {
      agentId,
      reason: 'Operator emergency agent credential revocation',
    });

    if (res?.ok) {
      setStatusBanner({
        type: 'ok',
        text: `Revoked ML-DSA-65 signing identity for "${agentId}". Signed messages from this identity will be rejected until re-issued.`,
      });
      await recordAuditEvent({
        action: 'QUANTUM_SHIELD_AGENT_REVOKED',
        category: 'security',
        severity: 'critical',
        summary: `Revoked ML-DSA-65 identity for specialist agent ${agentId}.`,
      });
    }
  };

  const handleReissueAgent = async (agentId: string) => {
    const res = await callAuthenticatedEndpoint<{
      ok: boolean;
      identity: { keyId: string };
      snapshot: QuantumShieldStatusSnapshot;
    }>(`agent_reissue_${agentId}`, '/api/quantum-shield/agents/reissue', { agentId });

    if (res?.ok) {
      setStatusBanner({
        type: 'ok',
        text: `Issued fresh short-lived ML-DSA-65 identity (${res.identity.keyId}) for "${agentId}".`,
      });
      await recordAuditEvent({
        action: 'QUANTUM_SHIELD_AGENT_REISSUED',
        category: 'security',
        severity: 'info',
        summary: `Re-issued ML-DSA-65 identity ${res.identity.keyId} for ${agentId}.`,
      });
    }
  };

  const handleSignVerifyRelease = async () => {
    const res = await callAuthenticatedEndpoint<{
      ok: boolean;
      manifest: {
        algorithm: string;
        releaseVersion: string;
        artifactName: string;
        artifactSha384: string;
        keyId: string;
        signedAt: string;
        signatureBytes: number;
      };
      verifiedClean: boolean;
      tamperedArtifactRejected: boolean;
      snapshot: QuantumShieldStatusSnapshot;
    }>('release_sign', '/api/quantum-shield/releases/sign-verify', {
      releaseVersion: releaseVersionInput,
      artifactName: 'god-sentinel-agent-bundle.tar.gz',
    });

    if (res?.ok) {
      const passed = res.verifiedClean && res.tamperedArtifactRejected;
      setLastVerification({
        kind: 'release_sig',
        title: `ML-DSA-65 Signed Software Release (${res.manifest.releaseVersion})`,
        passed,
        timestamp: new Date().toISOString(),
        lines: [
          `Artifact: ${res.manifest.artifactName} · Key ID: ${res.manifest.keyId} · Signature: ${res.manifest.signatureBytes} bytes`,
          `Artifact SHA-384: ${res.manifest.artifactSha384.slice(0, 36)}...`,
          `Clean Artifact Verified: ${res.verifiedClean ? 'YES' : 'NO'} · Tampered Artifact Rejected: ${res.tamperedArtifactRejected ? 'YES' : 'NO'}`,
        ],
      });
      setStatusBanner({
        type: passed ? 'ok' : 'err',
        text: passed
          ? `Signed and verified release manifest ${res.manifest.releaseVersion} with ML-DSA-65.`
          : 'Release manifest verification failed.',
      });
    }
  };

  const filteredAudit: ShieldAuditRecord[] = (() => {
    if (!snapshot) return [];
    if (auditFilter === 'failed') return snapshot.failedAlerts;
    if (auditFilter === 'auth_replay') {
      return snapshot.auditLog.filter(
        (ev) =>
          ev.eventType.startsWith('KAGGLE_') ||
          ev.eventType === 'AGENT_REPLAY_BLOCKED' ||
          ev.eventType === 'AGENT_VERIFY_FAILED' ||
          ev.eventType === 'ARGON2ID_VERIFIED'
      );
    }
    return snapshot.auditLog;
  })();

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-mono text-slate-400">
            <Lock className="w-3.5 h-3.5 text-blue-400" />
            <span>
              GOD Quantum Shield v{snapshot?.version ?? '1.0.0'} · Defense-in-Depth &amp; NIST
              Post-Quantum Cryptography
            </span>
          </div>
          <h1 className="text-2xl font-bold text-white tracking-tight">Quantum Shield</h1>
          <p className="text-sm text-slate-400 max-w-2xl">
            Live cryptographic posture across AES-256-GCM envelope encryption, Google Cloud KMS
            wrapping, NIST FIPS 203 ML-KEM-768 key establishment, NIST FIPS 204 ML-DSA-65 agent
            identities, HKDF-SHA-384 derivation, and RFC 9106 Argon2id hashing. No private keys are
            stored in Firestore or exposed to browser code.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchSnapshot()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-slate-200 rounded-lg whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh Posture</span>
        </button>
      </div>

      {adminTelemetryRestricted && publicHealth && (
        <div className="px-4 py-3 rounded-xl bg-blue-950/30 border border-blue-500/30 text-xs text-blue-100 flex flex-wrap items-center justify-between gap-3">
          <span>
            Public health: <strong className="font-mono text-emerald-300">{publicHealth.status}</strong>{' '}
            (v{publicHealth.version}, Cloud KMS {publicHealth.cloudKmsConfigured ? 'configured' : 'dev mode'}).
            Detailed audit logs, operator rotation history, agent identities, and KMS resource paths require
            verified administrator authorization.
          </span>
          {!firebaseUser && (
            <button
              type="button"
              onClick={signInWithGoogle}
              className="px-3 py-1.5 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              Sign in with Google
            </button>
          )}
        </div>
      )}

      {loadError && (
        <div className="px-4 py-3 rounded-xl bg-red-950/30 border border-red-500/30 text-xs text-red-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {statusBanner && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs flex items-center gap-2 ${
            statusBanner.type === 'ok'
              ? 'bg-emerald-950/30 border-emerald-500/30 text-emerald-200'
              : 'bg-red-950/30 border-red-500/30 text-red-200'
          }`}
        >
          {statusBanner.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
          )}
          <span>{statusBanner.text}</span>
        </div>
      )}

      {/* Top Metrics Strip */}
      <section className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-semibold text-white">Cryptographic Primitives &amp; Posture</h2>
          </div>
          <span className="text-xs font-mono text-slate-400 tabular-nums">
            Env: {snapshot?.environment ?? '—'} · Active Key: v
            {snapshot?.cryptography.keyManagement.activeKeyVersion ?? '—'} · Alerts:{' '}
            {snapshot?.metrics.failedVerificationAlerts ?? 0}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          <div className="border-t border-white/[0.07] pt-3 space-y-1">
            <span className="text-xs text-slate-500">Data Encryption (Symmetric)</span>
            <p className="text-sm font-mono font-semibold text-emerald-400">
              AES-256-GCM · AAD Bound
            </p>
            <p className="text-[11px] text-slate-400 font-mono tabular-nums">
              96-bit random IV · 128-bit auth tag · Per-record DEK
            </p>
          </div>

          <div className="border-t border-white/[0.07] pt-3 space-y-1">
            <span className="text-xs text-slate-500">Key Management (Envelope KEK)</span>
            <p
              className={`text-sm font-mono font-semibold ${
                snapshot?.cryptography.keyManagement.cloudKmsConfigured
                  ? 'text-emerald-400'
                  : 'text-amber-300'
              }`}
            >
              {snapshot?.cryptography.keyManagement.cloudKmsConfigured
                ? 'Google Cloud KMS Active'
                : 'Ephemeral Dev KEK (Local)'}
            </p>
            <p className="text-[11px] text-slate-400">
              {snapshot?.cryptography.keyManagement.cloudKmsConfigured
                ? snapshot.cryptography.keyManagement.kmsResourceRef
                : 'Fail-closed in production without GOD_KMS_KEY_RESOURCE'}
            </p>
          </div>

          <div className="border-t border-white/[0.07] pt-3 space-y-1">
            <span className="text-xs text-slate-500">Post-Quantum Key Establishment</span>
            <p className="text-sm font-mono font-semibold text-blue-300">
              ML-KEM-768 · NIST FIPS 203
            </p>
            <p className="text-[11px] text-slate-400 font-mono tabular-nums">
              pk {snapshot?.cryptography.postQuantumKem.publicKeyBytes ?? 1184}B · ct{' '}
              {snapshot?.cryptography.postQuantumKem.ciphertextBytes ?? 1088}B · @noble/post-quantum
            </p>
          </div>

          <div className="border-t border-white/[0.07] pt-3 space-y-1">
            <span className="text-xs text-slate-500">Post-Quantum Signatures</span>
            <p className="text-sm font-mono font-semibold text-blue-300">
              ML-DSA-65 · NIST FIPS 204
            </p>
            <p className="text-[11px] text-slate-400 font-mono tabular-nums">
              {snapshot?.cryptography.postQuantumSignatures.activeIdentities ?? 0} active ·{' '}
              {snapshot?.cryptography.postQuantumSignatures.revokedIdentities ?? 0} revoked ·
              Agent &amp; release signing
            </p>
          </div>

          <div className="border-t border-white/[0.07] pt-3 space-y-1">
            <span className="text-xs text-slate-500">Key Derivation Function</span>
            <p className="text-sm font-mono font-semibold text-emerald-400">
              HKDF-SHA-384 · RFC 5869
            </p>
            <p className="text-[11px] text-slate-400">
              Domain-separated context &amp; key-version binding
            </p>
          </div>

          <div className="border-t border-white/[0.07] pt-3 space-y-1">
            <span className="text-xs text-slate-500">Password Hashing</span>
            <p className="text-sm font-mono font-semibold text-emerald-400">
              Argon2id · RFC 9106
            </p>
            <p className="text-[11px] text-slate-400 font-mono tabular-nums">
              {snapshot?.cryptography.passwordHashing.memoryKiB ?? 65536} KiB · t=
              {snapshot?.cryptography.passwordHashing.iterations ?? 3} · p=
              {snapshot?.cryptography.passwordHashing.parallelism ?? 1}
            </p>
          </div>
        </div>
      </section>

      {/* Transport / TLS 1.3 Honesty + Recovery Readiness */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-white">
              Certificate &amp; Transport Security Status
            </h2>
            <span className="text-xs font-mono text-slate-400">
              Policy: {snapshot?.transport.tlsMinimumPolicy ?? 'TLS 1.3'}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs border-t border-white/[0.06] pt-3">
            <div>
              <span className="text-slate-500 block">Observed Transport</span>
              <span className="font-mono text-slate-200">
                {snapshot?.transport.observedProtocol === 'https'
                  ? 'HTTPS (Proxy / Edge Terminated)'
                  : 'HTTP (Local Preview Runtime)'}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block">Negotiated TLS Version</span>
              <span className="font-mono text-slate-200">
                {snapshot?.transport.negotiatedTlsVersion ?? 'Inspecting...'}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block">Post-Quantum TLS Handshake</span>
              <span className="font-mono text-amber-300">
                {snapshot?.transport.quantumResistantTransportVerified
                  ? 'Verified'
                  : 'Not Verified at Application Layer'}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block">HSTS &amp; Mutual Auth</span>
              <span className="font-mono text-slate-300">
                HSTS on HTTPS · {snapshot?.transport.mutualAuthSupported ?? 'ML-DSA-65'}
              </span>
            </div>
          </div>

          <p className="text-xs text-slate-400 bg-[#090c14] border border-white/[0.07] rounded-lg p-3 leading-relaxed">
            {snapshot?.transport.transportHonestyNote ??
              'Transport TLS negotiation is inspected directly from the runtime; Quantum Shield never claims post-quantum TLS transport unless the negotiated handshake is verified.'}
          </p>
        </section>

        <section className="lg:col-span-5 rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-white">Recovery &amp; Replay Readiness</h2>
            <span className="text-xs font-mono text-slate-400 tabular-nums">
              Skew ±{snapshot?.replayProtection.maxTimestampSkewSeconds ?? 300}s
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs border-t border-white/[0.06] pt-3">
            <div>
              <span className="text-slate-500 block">Active / Decrypt-Only / Revoked</span>
              <span className="font-mono text-white tabular-nums">
                {snapshot?.recovery.activeKeyCount ?? 0} /{' '}
                {snapshot?.recovery.decryptOnlyKeyCount ?? 0} /{' '}
                {snapshot?.recovery.revokedKeyCount ?? 0}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block">Replay Cache Entries</span>
              <span className="font-mono text-white tabular-nums">
                {snapshot?.replayProtection.agentNonceCacheSize ?? 0} agent ·{' '}
                {snapshot?.replayProtection.kaggleRequestIdCacheSize ?? 0} API
              </span>
            </div>
            <div>
              <span className="text-slate-500 block">Firestore Plaintext Keys</span>
              <span className="font-mono text-emerald-400">Zero (Prohibited)</span>
            </div>
            <div>
              <span className="text-slate-500 block">KMS-Backed Recovery</span>
              <span
                className={`font-mono ${
                  snapshot?.recovery.kmsBackedRecovery ? 'text-emerald-400' : 'text-amber-300'
                }`}
              >
                {snapshot?.recovery.kmsBackedRecovery ? 'Enabled' : 'Pending Cloud KMS'}
              </span>
            </div>
          </div>

          <p className="text-xs text-slate-400 bg-[#090c14] border border-white/[0.07] rounded-lg p-3 leading-relaxed">
            {snapshot?.recovery.summary ?? 'Loading recovery readiness status...'}
          </p>
        </section>
      </div>

      {/* Live Cryptographic Verification Workbench */}
      <section className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-semibold text-white">
              Live Cryptographic Verification Workbench
            </h2>
          </div>
          {!firebaseUser && (
            <button
              type="button"
              onClick={signInWithGoogle}
              className="px-3 py-1.5 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg cursor-pointer"
            >
              Sign in with Google to Run Live Proofs
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 border-t border-white/[0.06] pt-4">
          {/* Envelope Test */}
          <div className="space-y-2.5 bg-[#090c14] border border-white/[0.06] rounded-lg p-4 flex flex-col justify-between">
            <div className="space-y-2">
              <label
                htmlFor="qs-envelope-input"
                className="text-xs font-semibold text-white block"
              >
                1. AES-256-GCM Envelope + Tamper Proof
              </label>
              <input
                id="qs-envelope-input"
                type="text"
                value={envelopeSampleText}
                onChange={(e) => setEnvelopeSampleText(e.target.value)}
                className="w-full px-3 py-1.5 text-xs bg-[#0f131c] border border-white/[0.1] rounded-lg text-slate-200 focus:outline-none focus:border-blue-500"
              />
              <p className="text-[11px] text-slate-400">
                Encrypts with fresh 256-bit DEK + HKDF-SHA-384, verifies decryption, then proves
                altered AAD is rejected.
              </p>
            </div>
            <button
              type="button"
              disabled={!firebaseUser || busyAction !== null}
              onClick={() => void handleVerifyEnvelope()}
              className="w-full px-3 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'verify_envelope' ? 'Verifying Envelope...' : 'Run Envelope Proof'}
            </button>
          </div>

          {/* ML-KEM-768 Test */}
          <div className="space-y-2.5 bg-[#090c14] border border-white/[0.06] rounded-lg p-4 flex flex-col justify-between">
            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-white">
                2. ML-KEM-768 Key Establishment Proof
              </h3>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Generates a live NIST FIPS 203 ML-KEM-768 keypair, encapsulates and decapsulates a
                32-byte post-quantum shared secret, and derives matching session keys via
                HKDF-SHA-384.
              </p>
            </div>
            <button
              type="button"
              disabled={!firebaseUser || busyAction !== null}
              onClick={() => void handleRunMlKemTest()}
              className="w-full px-3 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'ml_kem_test' ? 'Running ML-KEM-768...' : 'Run ML-KEM-768 Proof'}
            </button>
          </div>

          {/* Signed Software Release Test */}
          <div className="space-y-2.5 bg-[#090c14] border border-white/[0.06] rounded-lg p-4 flex flex-col justify-between">
            <div className="space-y-2">
              <label
                htmlFor="qs-release-input"
                className="text-xs font-semibold text-white block"
              >
                3. ML-DSA-65 Signed Release Manifest
              </label>
              <input
                id="qs-release-input"
                type="text"
                value={releaseVersionInput}
                onChange={(e) => setReleaseVersionInput(e.target.value)}
                className="w-full px-3 py-1.5 text-xs font-mono bg-[#0f131c] border border-white/[0.1] rounded-lg text-slate-200 focus:outline-none focus:border-blue-500"
              />
              <p className="text-[11px] text-slate-400">
                Signs a Sentinel release bundle digest with ML-DSA-65 and proves tampered bytes fail
                verification.
              </p>
            </div>
            <button
              type="button"
              disabled={!firebaseUser || busyAction !== null}
              onClick={() => void handleSignVerifyRelease()}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg cursor-pointer disabled:opacity-50"
            >
              <FileSignature className="w-3.5 h-3.5" />
              <span>
                {busyAction === 'release_sign' ? 'Signing Release...' : 'Sign & Verify Release'}
              </span>
            </button>
          </div>
        </div>

        {lastVerification && (
          <div className="rounded-lg bg-[#07090f] border border-white/[0.08] p-4 space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span
                className={`font-semibold ${
                  lastVerification.passed ? 'text-emerald-400' : 'text-red-400'
                }`}
              >
                {lastVerification.passed ? 'VERIFIED' : 'FAILED'} · {lastVerification.title}
              </span>
              <span className="font-mono text-slate-500 tabular-nums">
                {new Date(lastVerification.timestamp).toLocaleTimeString()}
              </span>
            </div>
            <div className="space-y-1 font-mono text-[11px] text-slate-300">
              {lastVerification.lines.map((line, i) => (
                <p key={i}>{line}</p>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Key Versions, Rotation History & Emergency Revocation */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-blue-400" />
              <h2 className="text-sm font-semibold text-white">
                Key Versions &amp; Emergency Revocation
              </h2>
            </div>
            <span className="text-xs font-mono text-slate-400 tabular-nums">
              {snapshot?.keyVersions.length ?? 0} total versions
            </span>
          </div>

          <form
            onSubmit={handleRotateKey}
            className="flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-3"
          >
            <input
              type="text"
              value={rotationReason}
              onChange={(e) => setRotationReason(e.target.value)}
              aria-label="Key rotation reason"
              placeholder="Reason for key rotation..."
              className="flex-1 min-w-[200px] px-3 py-1.5 text-xs bg-[#090b10] border border-white/[0.1] rounded-lg text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
            />
            <button
              type="submit"
              disabled={!firebaseUser || busyAction !== null}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <RotateCw className="w-3.5 h-3.5" />
              <span>{busyAction === 'rotate_key' ? 'Rotating...' : 'Rotate Active Key'}</span>
            </button>
          </form>

          <div className="overflow-x-auto border-t border-white/[0.06]">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/[0.07] text-slate-500 font-medium">
                  <th className="py-2.5 pr-3">Version / Key ID</th>
                  <th className="py-2.5 pr-3">Status</th>
                  <th className="py-2.5 pr-3">SHA-384 Fingerprint</th>
                  <th className="py-2.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {(snapshot?.keyVersions || []).map((kv) => (
                  <tr key={kv.version}>
                    <td className="py-2.5 pr-3 font-mono">
                      <div className="text-white font-semibold">v{kv.version}</div>
                      <div className="text-[11px] text-slate-400">{kv.keyId}</div>
                    </td>
                    <td className="py-2.5 pr-3 font-mono">
                      <span
                        className={
                          kv.status === 'active'
                            ? 'text-emerald-400'
                            : kv.status === 'decrypt_only'
                              ? 'text-amber-300'
                              : 'text-red-400'
                        }
                      >
                        {kv.status}
                      </span>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-400">
                      {kv.fingerprintSha384.slice(0, 20)}...
                    </td>
                    <td className="py-2.5 text-right">
                      {kv.status !== 'revoked' ? (
                        <button
                          type="button"
                          disabled={!firebaseUser || busyAction !== null}
                          onClick={() => void handleRevokeKey(kv.version)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-red-950/40 hover:bg-red-900/50 border border-red-500/30 text-red-300 rounded-md cursor-pointer disabled:opacity-50"
                        >
                          <ShieldOff className="w-3 h-3" />
                          <span>Revoke</span>
                        </button>
                      ) : (
                        <span className="text-[11px] font-mono text-slate-500">Revoked</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="lg:col-span-5 rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-3">
          <h2 className="text-sm font-semibold text-white">Key Rotation &amp; Revocation History</h2>
          <div className="divide-y divide-white/[0.06] border-t border-white/[0.06] max-h-72 overflow-y-auto">
            {(snapshot?.rotationHistory || []).map((ev) => (
              <div key={ev.id} className="py-2.5 space-y-0.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`font-mono font-semibold ${
                      ev.action === 'emergency_revocation'
                        ? 'text-red-400'
                        : ev.action === 'rotation'
                          ? 'text-blue-300'
                          : 'text-emerald-400'
                    }`}
                  >
                    {ev.action}
                  </span>
                  <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                    {new Date(ev.timestamp).toLocaleTimeString()}
                  </span>
                </div>
                <p className="text-slate-300">{ev.reason}</p>
                <p className="text-[11px] font-mono text-slate-500">
                  {ev.fromVersion !== null ? `v${ev.fromVersion}` : 'init'} →{' '}
                  {ev.toVersion !== null ? `v${ev.toVersion}` : 'revoked'} · Actor: {ev.actor}
                </p>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* ML-DSA-65 Agent Identities */}
      <section className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <FileSignature className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-semibold text-white">
              ML-DSA-65 Agent Identity Verification Registry
            </h2>
          </div>
          <span className="text-xs font-mono text-slate-400 tabular-nums">
            Short-lived credentials · Unique per-agent NIST FIPS 204 signing keys
          </span>
        </div>

        <div className="overflow-x-auto border-t border-white/[0.06]">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.07] text-slate-500 font-medium">
                <th className="py-2.5 pr-3">Agent</th>
                <th className="py-2.5 pr-3">Key ID / Fingerprint</th>
                <th className="py-2.5 pr-3">Status / Expiry</th>
                <th className="py-2.5 pr-3 text-right">Signed / Verified / Failed</th>
                <th className="py-2.5 text-right">Controls</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {(snapshot?.agentIdentities || []).map((ag) => (
                <tr key={ag.agentId}>
                  <td className="py-2.5 pr-3">
                    <div className="font-medium text-white">{ag.agentName}</div>
                    <div className="text-[11px] font-mono text-slate-500">{ag.agentId}</div>
                  </td>
                  <td className="py-2.5 pr-3 font-mono text-[11px]">
                    <div className="text-slate-200">{ag.keyId}</div>
                    <div className="text-slate-500">
                      {ag.publicKeyFingerprintSha384.slice(0, 20)}... ({ag.publicKeyBytes}B pk)
                    </div>
                  </td>
                  <td className="py-2.5 pr-3 font-mono text-[11px]">
                    <div
                      className={
                        ag.status === 'active' ? 'text-emerald-400 font-semibold' : 'text-red-400'
                      }
                    >
                      {ag.status}
                    </div>
                    <div className="text-slate-500 tabular-nums">
                      exp {new Date(ag.expiresAt).toLocaleTimeString()}
                    </div>
                  </td>
                  <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-slate-300">
                    {ag.messagesSigned} / {ag.verificationsPassed} /{' '}
                    <span className={ag.verificationsFailed > 0 ? 'text-red-400' : 'text-slate-500'}>
                      {ag.verificationsFailed}
                    </span>
                  </td>
                  <td className="py-2.5 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1.5">
                      {ag.status === 'active' ? (
                        <>
                          <button
                            type="button"
                            disabled={!firebaseUser || busyAction !== null}
                            onClick={() => void handleVerifyAgentSignature(ag.agentId)}
                            className="px-2.5 py-1 text-[11px] font-medium bg-blue-600/20 hover:bg-blue-600/35 border border-blue-500/30 text-blue-200 rounded-md cursor-pointer disabled:opacity-50"
                          >
                            Sign &amp; Verify
                          </button>
                          <button
                            type="button"
                            disabled={!firebaseUser || busyAction !== null}
                            onClick={() => void handleRevokeAgent(ag.agentId)}
                            className="px-2.5 py-1 text-[11px] font-medium bg-red-950/40 hover:bg-red-900/50 border border-red-500/30 text-red-300 rounded-md cursor-pointer disabled:opacity-50"
                          >
                            Revoke
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={!firebaseUser || busyAction !== null}
                          onClick={() => void handleReissueAgent(ag.agentId)}
                          className="px-2.5 py-1 text-[11px] font-medium bg-emerald-950/40 hover:bg-emerald-900/50 border border-emerald-500/30 text-emerald-300 rounded-md cursor-pointer disabled:opacity-50"
                        >
                          Re-Issue Key
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Failed Verification Alerts & Security Audit Log */}
      <section className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Terminal className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-semibold text-white">
              Security Audit Log &amp; Verification Alerts
            </h2>
          </div>

          <div className="flex items-center gap-1.5">
            {(
              [
                { id: 'all', label: `All (${snapshot?.auditLog.length ?? 0})` },
                { id: 'failed', label: `Failed Alerts (${snapshot?.failedAlerts.length ?? 0})` },
                {
                  id: 'auth_replay',
                  label: `Auth & Replay (${snapshot?.metrics.authEventsCount ?? 0})`,
                },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setAuditFilter(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border cursor-pointer transition-colors ${
                  auditFilter === tab.id
                    ? 'bg-blue-600/20 border-blue-500/40 text-white'
                    : 'bg-[#090b10] border-white/[0.08] text-slate-400 hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {filteredAudit.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400 border-t border-white/[0.06]">
            {auditFilter === 'failed'
              ? 'No failed cryptographic verifications or replay attacks recorded in this session.'
              : 'No matching security audit records yet.'}
          </div>
        ) : (
          <div className="divide-y divide-white/[0.05] border-t border-white/[0.06] max-h-80 overflow-y-auto">
            {filteredAudit.slice(0, 40).map((ev) => (
              <div
                key={ev.id}
                className="py-2.5 flex flex-wrap items-start justify-between gap-3 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2 font-mono">
                    {!ev.verified ? (
                      <ShieldAlert className="w-3.5 h-3.5 text-red-400 shrink-0" />
                    ) : (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    )}
                    <span
                      className={
                        ev.severity === 'critical'
                          ? 'text-red-400 font-semibold'
                          : ev.severity === 'warning'
                            ? 'text-amber-300 font-semibold'
                            : 'text-blue-300 font-semibold'
                      }
                    >
                      {ev.eventType}
                    </span>
                    <span className="text-slate-500">·</span>
                    <span className="text-slate-300 truncate">{ev.target}</span>
                  </div>
                  <p className="text-slate-300">{ev.detail}</p>
                </div>
                <div className="text-right font-mono text-[11px] text-slate-500 shrink-0 tabular-nums">
                  <div>{ev.actor}</div>
                  <div>{new Date(ev.timestamp).toLocaleTimeString()}</div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
