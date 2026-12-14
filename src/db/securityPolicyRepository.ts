import type { NextFunction, Response } from 'express';
import { inArray } from 'drizzle-orm';
import { db } from './index.ts';
import { godSecurityPolicies } from './schema.ts';
import type { AuthenticatedRequest } from '../server/authMiddleware.ts';

export type EmergencyStopScope = 'none' | 'user' | 'global';

export interface EffectiveEmergencyStopState {
  engaged: boolean;
  scope: EmergencyStopScope;
  reason: string;
  updatedBy: string | null;
  updatedAt: string | null;
  userEngaged: boolean;
  globalEngaged: boolean;
}

export interface EmergencyStopPolicyStore {
  getEffectiveState(userId: string): Promise<EffectiveEmergencyStopState>;
  setPolicy(input: {
    scope: 'user' | 'global';
    userId?: string;
    engaged: boolean;
    actor: string;
    reason?: string;
  }): Promise<EffectiveEmergencyStopState>;
}

export function buildUserPolicyScopeKey(userId: string): string {
  return `user:${userId.trim()}`;
}

export const GLOBAL_POLICY_SCOPE_KEY = 'global';

/**
 * Authoritative PostgreSQL-backed Emergency Stop policy repository.
 * Never falls back to volatile memory on storage error; callers fail closed (HTTP 503).
 */
export class PostgresEmergencyStopPolicyStore implements EmergencyStopPolicyStore {
  async getEffectiveState(userId: string): Promise<EffectiveEmergencyStopState> {
    const trimmedUid = userId.trim();
    if (!trimmedUid) {
      throw new Error('Cannot evaluate Emergency Stop policy without a verified userId.');
    }

    const userKey = buildUserPolicyScopeKey(trimmedUid);
    const rows = await db
      .select()
      .from(godSecurityPolicies)
      .where(inArray(godSecurityPolicies.scopeKey, [GLOBAL_POLICY_SCOPE_KEY, userKey]));

    const globalRow = rows.find((r) => r.scopeKey === GLOBAL_POLICY_SCOPE_KEY);
    const userRow = rows.find((r) => r.scopeKey === userKey);

    const globalEngaged = Boolean(globalRow?.emergencyStop);
    const userEngaged = Boolean(userRow?.emergencyStop);

    if (globalEngaged && globalRow) {
      return {
        engaged: true,
        scope: 'global',
        reason: globalRow.reason || 'Global Emergency Stop is engaged by an administrator.',
        updatedBy: globalRow.updatedBy,
        updatedAt: globalRow.updatedAt.toISOString(),
        userEngaged,
        globalEngaged: true,
      };
    }

    if (userEngaged && userRow) {
      return {
        engaged: true,
        scope: 'user',
        reason: userRow.reason || 'Operator Emergency Stop is engaged.',
        updatedBy: userRow.updatedBy,
        updatedAt: userRow.updatedAt.toISOString(),
        userEngaged: true,
        globalEngaged: false,
      };
    }

    const latest = userRow || globalRow;
    return {
      engaged: false,
      scope: 'none',
      reason: '',
      updatedBy: latest?.updatedBy ?? null,
      updatedAt: latest?.updatedAt ? latest.updatedAt.toISOString() : null,
      userEngaged: false,
      globalEngaged: false,
    };
  }

  async setPolicy(input: {
    scope: 'user' | 'global';
    userId?: string;
    engaged: boolean;
    actor: string;
    reason?: string;
  }): Promise<EffectiveEmergencyStopState> {
    const isGlobal = input.scope === 'global';
    const uid = input.userId?.trim() || '';
    if (!isGlobal && !uid) {
      throw new Error('userId is required to update a user-scoped Emergency Stop policy.');
    }

    const scopeKey = isGlobal ? GLOBAL_POLICY_SCOPE_KEY : buildUserPolicyScopeKey(uid);
    const now = new Date();
    const boundedActor = (input.actor || uid || 'operator').slice(0, 120);
    const boundedReason = (input.reason || '').trim().slice(0, 240);

    await db
      .insert(godSecurityPolicies)
      .values({
        scopeKey,
        userId: isGlobal ? null : uid,
        emergencyStop: Boolean(input.engaged),
        reason: boundedReason,
        updatedBy: boundedActor,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: godSecurityPolicies.scopeKey,
        set: {
          emergencyStop: Boolean(input.engaged),
          reason: boundedReason,
          updatedBy: boundedActor,
          updatedAt: now,
        },
      });

    if (uid) {
      return this.getEffectiveState(uid);
    }

    return {
      engaged: Boolean(input.engaged),
      scope: input.engaged ? 'global' : 'none',
      reason: input.engaged
        ? boundedReason || 'Global Emergency Stop is engaged by an administrator.'
        : '',
      updatedBy: boundedActor,
      updatedAt: now.toISOString(),
      userEngaged: false,
      globalEngaged: Boolean(input.engaged),
    };
  }
}

export const defaultEmergencyStopStore: EmergencyStopPolicyStore =
  new PostgresEmergencyStopPolicyStore();

export async function resolveAuthoritativeEmergencyStop(
  userId: string,
  store: EmergencyStopPolicyStore = defaultEmergencyStopStore
): Promise<EffectiveEmergencyStopState> {
  return store.getEffectiveState(userId);
}

/**
 * Express middleware that enforces the authoritative server-persisted Emergency Stop
 * policy for authenticated operational routes. Completely ignores any client-provided
 * `req.body.emergencyStop` flag and fails closed (503) if persistent policy lookup fails.
 */
export function createEmergencyStopGuard(options?: {
  store?: EmergencyStopPolicyStore;
  actionLabel?: string;
}) {
  const store = options?.store ?? defaultEmergencyStopStore;
  const actionLabel = options?.actionLabel || 'this operation';

  return async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const uid = req.authUser?.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    try {
      const state = await store.getEffectiveState(uid);
      if (state.engaged) {
        res.status(423).json({
          error: `Emergency Stop is engaged (${state.scope} policy). Release Emergency Stop before running ${actionLabel}.`,
          emergencyStop: true,
          scope: state.scope,
          reason: state.reason,
        });
        return;
      }
      next();
    } catch (err) {
      console.error(
        'Emergency Stop policy verification failed (fail-closed):',
        err instanceof Error ? err.message : String(err)
      );
      res.status(503).json({
        error:
          'Unable to verify authoritative Emergency Stop policy from persistent storage. Operation blocked fail-closed.',
      });
    }
  };
}
