import express, { type Request, type Response } from 'express';
import type { AuthMiddleware, AuthenticatedRequest } from './authMiddleware.ts';
import {
  getQuantumShield,
  runMlKem768KeyEstablishment,
} from './quantumShieldCrypto.ts';

export type QuantumShieldAuthenticatedRequest = AuthenticatedRequest;

export function createQuantumShieldRouter(
  requireVerifiedFirebaseUser: AuthMiddleware,
  requireVerifiedAdmin: AuthMiddleware
): express.Router {
  const router = express.Router();

  // Minimal public liveness/health endpoint (zero audit logs, emails, agent identities, or KMS resource paths)
  router.get('/health', (_req: Request, res: Response) => {
    try {
      const shield = getQuantumShield();
      res.json(shield.getPublicHealthStatus());
    } catch (err) {
      console.error('[GOD-X Quantum Shield] Health check error:', err);
      res.status(503).json({
        status: 'degraded',
        error: 'Quantum Shield security state unavailable.',
      });
    }
  });

  // Full cryptographic posture, audit logs, agent identities, and KMS details (Verified Admin only)
  router.get(
    '/status',
    requireVerifiedAdmin,
    async (req: QuantumShieldAuthenticatedRequest, res: Response) => {
      try {
        const shield = getQuantumShield();
        res.json(await shield.getStatusSnapshotAsync(req));
      } catch (err) {
        console.error('[GOD-X Quantum Shield] Status snapshot error:', err);
        res.status(503).json({
          error: 'Quantum Shield security state unavailable.',
        });
      }
    }
  );

  // Rotate active AES-256-GCM data encryption key version (Admin only)
  router.post(
    '/keys/rotate',
    requireVerifiedAdmin,
    async (req: QuantumShieldAuthenticatedRequest, res: Response) => {
      const shield = getQuantumShield();
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      const rawReason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      const reason = rawReason.slice(0, 180) || 'Operator-initiated key rotation';

      try {
        const newKey = await shield.rotateDataKeyAsync(actor, reason);
        res.json({
          ok: true,
          newKey,
          snapshot: await shield.getStatusSnapshotAsync(req),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Key rotation failed.',
        });
      }
    }
  );

  // Emergency revoke a specific key version (Admin only)
  router.post(
    '/keys/revoke',
    requireVerifiedAdmin,
    async (req: QuantumShieldAuthenticatedRequest, res: Response) => {
      const shield = getQuantumShield();
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      const version = Number(req.body?.version);
      if (!Number.isInteger(version) || version < 1) {
        res.status(400).json({ error: 'Provide a valid integer key version to revoke.' });
        return;
      }
      const rawReason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      const reason = rawReason.slice(0, 180) || 'Emergency operator revocation';

      try {
        const result = await shield.revokeKeyVersionAsync({
          version,
          actor,
          reason,
          isVerifiedAdmin: Boolean(req.authUser?.isAdmin),
          disableInKms: Boolean(req.body?.disableInKms),
          scheduleKmsDestruction: Boolean(req.body?.scheduleKmsDestruction),
          migrationCompleted: Boolean(req.body?.migrationCompleted),
        });
        res.json({
          ok: true,
          revoked: result.revokedVersion,
          revocationRecord: result.revocationRecord,
          replacementVersion: result.replacementVersion,
          snapshot: await shield.getStatusSnapshotAsync(req),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to revoke key version.';
        const status = msg.includes('Forbidden')
          ? 403
          : msg.includes('does not exist')
            ? 404
            : msg.includes('migrationCompleted')
              ? 400
              : 500;
        res.status(status).json({ error: msg });
      }
    }
  );

  // Live AES-256-GCM + HKDF-SHA-384 envelope encryption, decryption, and tamper-detection check
  router.post(
    '/crypto/envelope-verify',
    requireVerifiedFirebaseUser,
    async (req: QuantumShieldAuthenticatedRequest, res: Response) => {
      const shield = getQuantumShield();
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      const sampleText =
        typeof req.body?.sampleText === 'string' && req.body.sampleText.trim()
          ? req.body.sampleText.trim().slice(0, 512)
          : 'GOD-X Quantum Shield envelope verification payload';
      const domain =
        typeof req.body?.domain === 'string' && /^[a-zA-Z0-9_.-]{2,48}$/.test(req.body.domain.trim())
          ? req.body.domain.trim()
          : 'workspace-verification';

      try {
        const aadContext = `uid:${req.authUser!.uid}`;
        const envelope = await shield.encryptEnvelope({
          plaintext: sampleText,
          domain,
          aadContext,
          actor,
        });
        const decrypted = await shield.decryptEnvelope({
          envelope,
          aadContext,
          actor,
        });

        // Prove tamper detection by attempting decryption with altered AAD
        let tamperRejected = false;
        try {
          await shield.decryptEnvelope({
            envelope,
            aadContext: `${aadContext}:tampered`,
            actor,
          });
        } catch {
          tamperRejected = true;
        }

        res.json({
          ok: true,
          roundTripMatched: decrypted === sampleText,
          tamperRejected,
          envelopeSummary: {
            schemaVersion: envelope.schemaVersion,
            algorithm: envelope.algorithm,
            kdf: envelope.kdf,
            kmsMode: envelope.kmsMode,
            keyVersion: envelope.keyVersion,
            keyId: envelope.keyId,
            domain: envelope.domain,
            ciphertextBytes: Buffer.from(envelope.ciphertextB64, 'base64').length,
            aadSha384Prefix: envelope.aadSha384.slice(0, 24),
          },
          ...(req.authUser?.isAdmin ? { snapshot: await shield.getStatusSnapshotAsync(req) } : {}),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Envelope verification failed.',
        });
      }
    }
  );

  // Live NIST FIPS 203 ML-KEM-768 + HKDF-SHA-384 post-quantum key establishment verification
  router.post(
    '/crypto/ml-kem-test',
    requireVerifiedFirebaseUser,
    async (req: QuantumShieldAuthenticatedRequest, res: Response) => {
      const shield = getQuantumShield();
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      const domain =
        typeof req.body?.domain === 'string' && /^[a-zA-Z0-9_.-]{2,48}$/.test(req.body.domain.trim())
          ? req.body.domain.trim()
          : 'pq-session-establishment';

      try {
        const result = runMlKem768KeyEstablishment(domain);
        const audit = shield.recordAudit({
          eventType: 'ML_KEM_ESTABLISHED',
          severity: 'info',
          actor,
          target: domain,
          detail: `Completed ML-KEM-768 encapsulation/decapsulation + HKDF-SHA-384 session derivation (match=${result.sharedSecretsMatch && result.sessionKeysMatch}).`,
          verified: result.sharedSecretsMatch && result.sessionKeysMatch,
        });
        await shield.getStateStore().auditEvents.record(audit);

        res.json({
          ok: true,
          result,
          ...(req.authUser?.isAdmin ? { snapshot: await shield.getStatusSnapshotAsync(req) } : {}),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'ML-KEM-768 verification failed.',
        });
      }
    }
  );

  // Live ML-DSA-65 agent message signing, verification, replay rejection, and tamper check
  router.post(
    '/agents/sign-verify',
    requireVerifiedFirebaseUser,
    async (req: QuantumShieldAuthenticatedRequest, res: Response) => {
      const shield = getQuantumShield();
      const agentId =
        typeof req.body?.agentId === 'string' && req.body.agentId.trim()
          ? req.body.agentId.trim()
          : 'god_commander';
      const testTamper = Boolean(req.body?.testTamper);

      try {
        const signed = await shield.signAgentMessageAsync({
          agentId,
          audience: 'god_commander',
          payload: {
            kind: 'quantum_shield_verification',
            operatorUid: req.authUser!.uid,
            checkedAt: new Date().toISOString(),
          },
          ttlSeconds: 300,
        });

        const firstVerify = await shield.verifyAgentMessageAsync(signed, {
          enforceReplayProtection: true,
        });
        const replayVerify = await shield.verifyAgentMessageAsync(signed, {
          enforceReplayProtection: true,
        });

        let tamperRejected: boolean | null = null;
        if (testTamper) {
          const tampered = {
            ...signed,
            payload: { ...signed.payload, tampered: true },
          };
          tamperRejected = !(
            await shield.verifyAgentMessageAsync(tampered, {
              enforceReplayProtection: false,
            })
          ).valid;
        }

        res.json({
          ok: true,
          agentId,
          keyId: signed.keyId,
          messageId: signed.messageId,
          algorithm: signed.algorithm,
          signatureBytes: Buffer.from(signed.signatureB64, 'base64').length,
          firstVerificationPassed: firstVerify.valid,
          replayBlocked: !replayVerify.valid,
          replayReason: replayVerify.reason,
          tamperRejected,
          ...(req.authUser?.isAdmin ? { snapshot: await shield.getStatusSnapshotAsync(req) } : {}),
        });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Agent signing verification failed.',
        });
      }
    }
  );

  // Emergency revoke an agent ML-DSA-65 identity (Admin only)
  router.post(
    '/agents/revoke',
    requireVerifiedAdmin,
    async (req: QuantumShieldAuthenticatedRequest, res: Response) => {
      const shield = getQuantumShield();
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      const agentId = typeof req.body?.agentId === 'string' ? req.body.agentId.trim() : '';
      if (!agentId) {
        res.status(400).json({ error: 'agentId is required.' });
        return;
      }
      const reason =
        typeof req.body?.reason === 'string' && req.body.reason.trim()
          ? req.body.reason.trim().slice(0, 180)
          : 'Operator emergency identity revocation';
      try {
        const identity = await shield.revokeAgentIdentityAsync(agentId, actor, reason);
        res.json({
          ok: true,
          identity,
          snapshot: await shield.getStatusSnapshotAsync(req),
        });
      } catch (err) {
        res.status(404).json({
          error: err instanceof Error ? err.message : 'Could not revoke agent identity.',
        });
      }
    }
  );

  // Re-issue a fresh short-lived ML-DSA-65 identity for an agent (Admin only)
  router.post(
    '/agents/reissue',
    requireVerifiedAdmin,
    async (req: QuantumShieldAuthenticatedRequest, res: Response) => {
      const shield = getQuantumShield();
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      const agentId = typeof req.body?.agentId === 'string' ? req.body.agentId.trim() : '';
      try {
        const snap = await shield.getStatusSnapshotAsync(req);
        const existing = snap.agentIdentities.find((a) => a.agentId === agentId);
        if (!existing) {
          res.status(404).json({ error: `Unknown agent "${agentId}".` });
          return;
        }
        const reissued = await shield.issueAgentIdentityAsync(
          existing.agentId,
          existing.agentName,
          existing.permissions,
          actor,
          'Admin-authorized ML-DSA-65 identity reissuance'
        );
        res.json({
          ok: true,
          identity: reissued,
          snapshot: await shield.getStatusSnapshotAsync(req),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Could not reissue agent identity.',
        });
      }
    }
  );

  // Sign & verify a GOD-X software release manifest with ML-DSA-65
  router.post(
    '/releases/sign-verify',
    requireVerifiedFirebaseUser,
    async (req: QuantumShieldAuthenticatedRequest, res: Response) => {
      const shield = getQuantumShield();
      const releaseVersion =
        typeof req.body?.releaseVersion === 'string' && req.body.releaseVersion.trim()
          ? req.body.releaseVersion.trim().slice(0, 48)
          : 'god-x-v1.0.0-quantum-shield';
      const artifactName =
        typeof req.body?.artifactName === 'string' && req.body.artifactName.trim()
          ? req.body.artifactName.trim().slice(0, 96)
          : 'god-sentinel-agent-bundle.tar.gz';

      try {
        const artifactContent = `release=${releaseVersion};artifact=${artifactName};ts=${Date.now()}`;
        const manifest = shield.signReleaseManifest({
          releaseVersion,
          artifactName,
          artifactContent,
          signerAgentId: 'god_commander',
        });
        const verifyOk = shield.verifyReleaseManifest(manifest, artifactContent);
        const tamperFail = shield.verifyReleaseManifest(manifest, `${artifactContent}:tampered`);

        res.json({
          ok: true,
          manifest: {
            algorithm: manifest.algorithm,
            releaseVersion: manifest.releaseVersion,
            artifactName: manifest.artifactName,
            artifactSha384: manifest.artifactSha384,
            keyId: manifest.keyId,
            signedAt: manifest.signedAt,
            signatureBytes: Buffer.from(manifest.signatureB64, 'base64').length,
          },
          verifiedClean: verifyOk.valid,
          tamperedArtifactRejected: !tamperFail.valid,
          ...(req.authUser?.isAdmin ? { snapshot: await shield.getStatusSnapshotAsync(req) } : {}),
        });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Release signing failed.',
        });
      }
    }
  );

  return router;
}
