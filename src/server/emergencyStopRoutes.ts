import express, { type Response, type Router } from 'express';
import {
  defaultEmergencyStopStore,
  type EmergencyStopPolicyStore,
} from '../db/securityPolicyRepository.ts';
import type { AuthMiddleware, AuthenticatedRequest } from './authMiddleware.ts';
import { getQuantumShield } from './quantumShieldCrypto.ts';
import { recordDigitalCoreAudit } from './digitalCore/auditLedger.ts';

export interface EmergencyStopSafeShutdownHookResult {
  cancelledMissionIds: string[];
}

export interface EmergencyStopRouterOptions {
  requireVerifiedUser: AuthMiddleware;
  store?: EmergencyStopPolicyStore;
  onEmergencyStopEngaged?: (info: {
    scope: 'user' | 'global';
    userId: string;
    reason: string;
    actor: string;
  }) => EmergencyStopSafeShutdownHookResult;
}

export function createEmergencyStopRouter(options: EmergencyStopRouterOptions): Router {
  const router = express.Router();
  const store = options.store ?? defaultEmergencyStopStore;

  // GET /api/system/emergency-stop — authoritative server-persisted Emergency Stop state
  router.get(
    '/',
    options.requireVerifiedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUser?.uid;
      if (!uid) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      try {
        const state = await store.getEffectiveState(uid);
        res.json({
          ok: true,
          policy: state,
          safetyNotice:
            'Software Emergency Stop halts digital GOD-X operations and cancels active agent tasks, but does NOT guarantee physical safety for robots or hardware.',
        });
      } catch (err) {
        console.error(
          'Failed to read authoritative Emergency Stop policy:',
          err instanceof Error ? err.message : String(err)
        );
        res.status(503).json({
          error: 'Unable to read Emergency Stop policy from persistent storage.',
        });
      }
    }
  );

  // PUT /api/system/emergency-stop — engage (verified user for user-scope; admin for global)
  // or reset (verified administrator ONLY for both user and global scopes).
  router.put(
    '/',
    options.requireVerifiedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUser?.uid;
      if (!uid) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const body = (req.body || {}) as {
        engaged?: unknown;
        scope?: unknown;
        reason?: unknown;
        targetUserId?: unknown;
      };

      if (typeof body.engaged !== 'boolean') {
        res.status(400).json({ error: 'Field "engaged" must be a boolean.' });
        return;
      }

      const scope = body.scope === 'global' ? 'global' : 'user';
      const actor = req.authUser?.email || uid;

      if (scope === 'global' && !req.authUser?.isAdmin) {
        await recordDigitalCoreAudit({
          category: 'emergency_stop',
          eventType: 'EMERGENCY_STOP_DENIED',
          severity: 'warning',
          tenantId: uid,
          actor,
          actorType: 'user',
          target: 'emergency-stop:global',
          outcome: 'deny',
          detail: 'Non-admin attempted to modify global Emergency Stop policy.',
        }).catch(() => undefined);
        res.status(403).json({
          error: 'Administrator privileges are required to modify the global Emergency Stop policy.',
        });
        return;
      }

      // Phase 5 invariant: ONLY authorized administrators may reset (disengage) an Emergency Stop
      if (body.engaged === false && !req.authUser?.isAdmin) {
        await recordDigitalCoreAudit({
          category: 'emergency_stop',
          eventType: 'EMERGENCY_STOP_RESET_DENIED',
          severity: 'warning',
          tenantId: uid,
          actor,
          actorType: 'user',
          target: scope === 'global' ? 'emergency-stop:global' : `emergency-stop:${uid}`,
          outcome: 'deny',
          detail: 'Non-admin attempted to reset Emergency Stop policy. Administrator privileges are required.',
        }).catch(() => undefined);
        res.status(403).json({
          error: 'Forbidden: only verified administrators may reset an active Emergency Stop.',
        });
        return;
      }

      const effectiveUserId =
        scope === 'user' &&
        req.authUser?.isAdmin &&
        typeof body.targetUserId === 'string' &&
        body.targetUserId.trim().length > 0
          ? body.targetUserId.trim().slice(0, 128)
          : uid;

      const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 240) : '';
      const targetLabel =
        scope === 'global' ? 'emergency-stop:global' : `emergency-stop:${effectiveUserId}`;

      try {
        const policy = await store.setPolicy({
          scope,
          userId: effectiveUserId,
          engaged: body.engaged,
          actor,
          reason,
        });

        let safeShutdown: EmergencyStopSafeShutdownHookResult = { cancelledMissionIds: [] };
        if (body.engaged && options.onEmergencyStopEngaged) {
          try {
            safeShutdown = options.onEmergencyStopEngaged({
              scope,
              userId: effectiveUserId,
              reason,
              actor,
            });
          } catch {
            // Persisted Emergency Stop remains active even if in-process mission hook throws
          }
        }

        const detail = body.engaged
          ? `Engaged server-enforced ${scope} Emergency Stop policy. Cancelled ${safeShutdown.cancelledMissionIds.length} active mission(s).${reason ? ` Reason: ${reason}` : ''}`
          : `Administrator reset server-enforced ${scope} Emergency Stop policy.${reason ? ` Reason: ${reason}` : ''}`;

        try {
          getQuantumShield().recordAudit({
            eventType: 'EMERGENCY_STOP_UPDATED',
            severity: body.engaged ? 'critical' : 'warning',
            actor,
            target: targetLabel,
            detail,
            verified: true,
          });
        } catch {
          // Never fail the policy persistence response due to legacy audit telemetry error
        }

        await recordDigitalCoreAudit({
          category: 'emergency_stop',
          eventType: body.engaged ? 'EMERGENCY_STOP_ACTIVATED' : 'EMERGENCY_STOP_RESET',
          severity: body.engaged ? 'critical' : 'warning',
          tenantId: scope === 'global' ? null : effectiveUserId,
          actor,
          actorType: req.authUser?.isAdmin ? 'admin' : 'user',
          target: targetLabel,
          outcome: 'allow',
          detail,
        }).catch(() => undefined);

        res.json({
          ok: true,
          policy,
          safeShutdown,
          safetyNotice:
            'Software Emergency Stop halts digital GOD-X operations and cancels active agent tasks, but does NOT guarantee physical safety for robots or hardware.',
        });
      } catch (err) {
        console.error(
          'Failed to persist Emergency Stop policy:',
          err instanceof Error ? err.message : String(err)
        );
        res.status(503).json({
          error: 'Unable to persist Emergency Stop policy to PostgreSQL.',
        });
      }
    }
  );

  return router;
}
