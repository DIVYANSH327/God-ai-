import type { NextFunction, Request, Response } from 'express';

export interface VerifiedTokenPayload {
  uid: string;
  email?: string;
  email_verified?: boolean;
  admin?: unknown;
  role?: unknown;
  roles?: unknown;
  [key: string]: unknown;
}

export interface VerifiedAuthUser {
  uid: string;
  email?: string;
  emailVerified: boolean;
  isAdmin: boolean;
  adminSource?: 'firebase_custom_claim' | 'server_env_allowlist';
}

export interface AuthenticatedRequest extends Request {
  authUser?: VerifiedAuthUser;
}

export type AuthMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
) => Promise<void>;

export interface AdminEvaluationResult {
  isAdmin: boolean;
  adminSource?: 'firebase_custom_claim' | 'server_env_allowlist';
}

const VALID_ADMIN_CLAIM_ROLES = new Set(['admin', 'security_admin', 'super_admin']);

function parseAllowlist(raw: string | undefined, lowercase: boolean): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => (lowercase ? item.toLowerCase() : item))
  );
}

/**
 * Evaluates administrator privileges strictly from a cryptographically verified
 * Firebase ID token and server-side environment allowlists.
 *
 * Security invariants:
 * - Denies by default.
 * - Requires `email_verified === true` on the verified token.
 * - Never inspects request bodies, headers, cookies, or query parameters.
 */
export function evaluateVerifiedAdminClaims(
  decoded: VerifiedTokenPayload,
  env: NodeJS.ProcessEnv = process.env
): AdminEvaluationResult {
  if (!decoded || typeof decoded.uid !== 'string' || !decoded.uid.trim()) {
    return { isAdmin: false };
  }
  if (decoded.email_verified !== true) {
    return { isAdmin: false };
  }

  // 1. Cryptographically signed Firebase Auth custom claims
  if (decoded.admin === true) {
    return { isAdmin: true, adminSource: 'firebase_custom_claim' };
  }
  if (typeof decoded.role === 'string' && VALID_ADMIN_CLAIM_ROLES.has(decoded.role.toLowerCase())) {
    return { isAdmin: true, adminSource: 'firebase_custom_claim' };
  }
  if (
    Array.isArray(decoded.roles) &&
    decoded.roles.some(
      (r) => typeof r === 'string' && VALID_ADMIN_CLAIM_ROLES.has(r.toLowerCase())
    )
  ) {
    return { isAdmin: true, adminSource: 'firebase_custom_claim' };
  }

  // 2. Explicit server-side operator allowlist (for Starter Tier / break-glass ops)
  const adminUids = parseAllowlist(env.GOD_ADMIN_UIDS, false);
  if (adminUids.size > 0 && adminUids.has(decoded.uid)) {
    return { isAdmin: true, adminSource: 'server_env_allowlist' };
  }

  const adminEmails = parseAllowlist(env.GOD_ADMIN_EMAILS, true);
  const normalizedEmail = typeof decoded.email === 'string' ? decoded.email.trim().toLowerCase() : '';
  if (adminEmails.size > 0 && normalizedEmail && adminEmails.has(normalizedEmail)) {
    return { isAdmin: true, adminSource: 'server_env_allowlist' };
  }

  return { isAdmin: false };
}

export interface RateLimitCheckResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
  limit: number;
}

export interface AuthMiddlewareFactoryOptions {
  verifyIdToken: (idToken: string) => Promise<VerifiedTokenPayload>;
  checkRateLimit?: (uid: string) => RateLimitCheckResult | Promise<RateLimitCheckResult>;
  env?: NodeJS.ProcessEnv;
  onAdminDenied?: (info: { uid: string; email?: string; path: string; method: string }) => void;
  onAuthFailure?: (info: { reason: string; path: string; method: string; uid?: string }) => void;
}

export function createAuthMiddlewares(options: AuthMiddlewareFactoryOptions): {
  requireVerifiedFirebaseUser: AuthMiddleware;
  requireVerifiedAdmin: AuthMiddleware;
} {
  const verifyUserInternal = async (
    req: AuthenticatedRequest,
    res: Response
  ): Promise<VerifiedAuthUser | null> => {
    const reqPath = req.originalUrl || req.path;
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      options.onAuthFailure?.({
        reason: 'missing_bearer_header',
        path: reqPath,
        method: req.method,
      });
      res.status(401).json({
        error: 'Authentication required. Sign in with Google to access GOD-X services.',
      });
      return null;
    }

    const idToken = authHeader.slice('Bearer '.length).trim();
    if (!idToken) {
      options.onAuthFailure?.({
        reason: 'empty_bearer_token',
        path: reqPath,
        method: req.method,
      });
      res.status(401).json({ error: 'Missing Firebase authentication token.' });
      return null;
    }

    try {
      const decoded = await options.verifyIdToken(idToken);
      if (decoded.email_verified !== true) {
        options.onAuthFailure?.({
          reason: 'unverified_email',
          path: reqPath,
          method: req.method,
          uid: decoded.uid,
        });
        res.status(403).json({
          error: 'Verified Google account email is required to execute GOD-X requests.',
        });
        return null;
      }

      if (options.checkRateLimit) {
        const rate = await options.checkRateLimit(decoded.uid);
        res.setHeader('X-RateLimit-Limit', String(rate.limit));
        res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
        if (!rate.allowed) {
          res.setHeader('Retry-After', String(rate.retryAfterSec));
          res.status(429).json({
            error: `Rate limit exceeded (${rate.limit} req/min). Retry in ${rate.retryAfterSec}s.`,
          });
          return null;
        }
      }

      const adminEval = evaluateVerifiedAdminClaims(decoded, options.env ?? process.env);
      const authUser: VerifiedAuthUser = {
        uid: decoded.uid,
        email: typeof decoded.email === 'string' ? decoded.email : undefined,
        emailVerified: true,
        isAdmin: adminEval.isAdmin,
        ...(adminEval.adminSource ? { adminSource: adminEval.adminSource } : {}),
      };
      req.authUser = authUser;
      return authUser;
    } catch {
      options.onAuthFailure?.({
        reason: 'invalid_or_expired_token',
        path: reqPath,
        method: req.method,
      });
      res.status(401).json({
        error: 'Invalid or expired session token. Please sign in with Google again.',
      });
      return null;
    }
  };

  const requireVerifiedFirebaseUser: AuthMiddleware = async (req, res, next) => {
    const authReq = req as AuthenticatedRequest;
    const user = await verifyUserInternal(authReq, res);
    if (!user) return;
    next();
  };

  const requireVerifiedAdmin: AuthMiddleware = async (req, res, next) => {
    const authReq = req as AuthenticatedRequest;
    const user = authReq.authUser ?? (await verifyUserInternal(authReq, res));
    if (!user) return;

    if (!user.emailVerified || !user.isAdmin) {
      options.onAdminDenied?.({
        uid: user.uid,
        email: user.email,
        path: req.originalUrl || req.path,
        method: req.method,
      });
      res.status(403).json({
        error:
          'Forbidden: verified administrator privileges are required for this security operation.',
      });
      return;
    }

    next();
  };

  return { requireVerifiedFirebaseUser, requireVerifiedAdmin };
}

export type OperationRateLimitConsumer = (params: {
  principalId: string;
  operation: string;
  maxRequests: number;
  windowMs: number;
}) => Promise<RateLimitCheckResult> | RateLimitCheckResult;

/**
 * Operation-specific fail-closed per-UID rate limiter for compute-heavy and
 * upstream AI endpoints (runs AFTER `requireVerifiedUser`).
 */
export function createOperationRateLimiter(options: {
  operation: string;
  maxRequests: number;
  windowMs?: number;
  consume: OperationRateLimitConsumer;
}): AuthMiddleware {
  const windowMs = options.windowMs ?? 60_000;
  return async (req: Request, res: Response, next: NextFunction) => {
    const authReq = req as AuthenticatedRequest;
    const principalId = authReq.authUser?.uid || `ip:${req.ip || 'unknown'}`;
    let rate: RateLimitCheckResult;
    try {
      rate = await options.consume({
        principalId,
        operation: options.operation,
        maxRequests: options.maxRequests,
        windowMs,
      });
    } catch {
      res.status(503).json({
        error: 'Rate-limiting security state store is temporarily unavailable. Request rejected fail-closed.',
      });
      return;
    }

    res.setHeader('X-RateLimit-Limit', String(rate.limit));
    res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({
        error: `Rate limit exceeded for ${options.operation} (${rate.limit} req/${Math.round(windowMs / 1000)}s). Retry in ${rate.retryAfterSec}s.`,
      });
      return;
    }

    next();
  };
}

