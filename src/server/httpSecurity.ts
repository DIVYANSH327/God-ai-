import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';

export const PERMISSIONS_POLICY_HEADER =
  'camera=(self), microphone=(self), geolocation=(), payment=(), usb=(), interest-cohort=()';

export interface CspOptions {
  isProduction?: boolean;
  additionalFrameAncestors?: string[];
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || trimmed.includes('*')) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseFrameAncestorEntries(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => {
      if (!item || item === '*') return false;
      if (item === "'self'" || item === "'none'") return true;
      return /^https:\/\/(\*\.)?[a-z0-9.-]+(:\d+)?$/i.test(item);
    });
}

/**
 * Builds a Content-Security-Policy tailored for GOD-X:
 * - Supports Firebase Auth & Firestore, Google Fonts, camera/microphone/TTS blob & data URLs,
 *   and server-proxied Gemini API calls ('self').
 * - Avoids 'unsafe-eval' and wildcard '*' script/connect sources.
 * - Preserves AI Studio preview iframe embedding via explicit frame-ancestors allowlist.
 */
export function buildContentSecurityPolicy(options?: CspOptions): string {
  const isProduction = options?.isProduction ?? process.env.NODE_ENV === 'production';

  const scriptSrc = isProduction
    ? ["'self'", 'https://apis.google.com', 'https://www.gstatic.com']
    : ["'self'", "'unsafe-inline'", 'https://apis.google.com', 'https://www.gstatic.com'];

  const connectSrc = [
    "'self'",
    'https://*.googleapis.com',
    'https://*.firebaseio.com',
    'https://*.firebaseapp.com',
    'https://identitytoolkit.googleapis.com',
    'https://securetoken.googleapis.com',
    'https://firestore.googleapis.com',
    'https://apis.google.com',
    'wss://*.firebaseio.com',
  ];

  const defaultFrameAncestors = [
    "'self'",
    'https://aistudio.google.com',
    'https://*.googleusercontent.com',
    'https://*.cloud.google.com',
  ];

  const extraFrameAncestors = options?.additionalFrameAncestors ?? [];
  const frameAncestors = Array.from(new Set([...defaultFrameAncestors, ...extraFrameAncestors]));

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors.join(' ')}`,
    `script-src ${scriptSrc.join(' ')}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https://*.googleusercontent.com https://lh3.googleusercontent.com https://www.gstatic.com",
    "media-src 'self' blob: data:",
    `connect-src ${connectSrc.join(' ')}`,
    "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com https://apis.google.com",
    "worker-src 'self' blob:",
  ];

  if (isProduction) {
    directives.push('upgrade-insecure-requests');
  }

  return directives.join('; ');
}

/**
 * Resolves the explicit CORS origin allowlist from environment configuration.
 * Wildcard entries (`*`) are strictly rejected so credentials are never paired with `*`.
 */
export function resolveAllowedCorsOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const allowed = new Set<string>();
  const isProduction = (env.NODE_ENV || 'development').trim().toLowerCase() === 'production';

  const configured = (env.GOD_CORS_ALLOWED_ORIGINS || '').split(',');
  for (const candidate of configured) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  const appUrl = env.APP_URL?.trim();
  if (appUrl && appUrl !== 'MY_APP_URL') {
    const normalizedAppOrigin = normalizeOrigin(appUrl);
    if (normalizedAppOrigin) {
      allowed.add(normalizedAppOrigin);
    }
  }

  if (!isProduction) {
    allowed.add('http://localhost:3000');
    allowed.add('http://127.0.0.1:3000');
  }

  return allowed;
}

export interface SecurityHeadersMiddlewareOptions {
  isProduction?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function createSecurityHeadersMiddleware(options?: SecurityHeadersMiddlewareOptions) {
  const env = options?.env ?? process.env;
  const isProduction =
    options?.isProduction ?? (env.NODE_ENV || 'development').trim().toLowerCase() === 'production';
  const extraFrameAncestors = parseFrameAncestorEntries(env.GOD_CSP_FRAME_ANCESTORS);
  const cspHeader = buildContentSecurityPolicy({
    isProduction,
    additionalFrameAncestors: extraFrameAncestors,
  });

  return (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Content-Security-Policy', cspHeader);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY_HEADER);

    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto === 'https' || req.secure) {
      res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    }
    next();
  };
}

export interface CorsMiddlewareOptions {
  allowedOrigins?: Set<string> | string[];
  env?: NodeJS.ProcessEnv;
}

function getRequestSelfOrigin(req: Request): string | null {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim();
  if (!host) return null;
  const proto =
    String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase() || (req.secure ? 'https' : 'http');
  return normalizeOrigin(`${proto}://${host}`);
}

export function createCorsMiddleware(options?: CorsMiddlewareOptions) {
  const allowlist = options?.allowedOrigins
    ? new Set(
        Array.from(options.allowedOrigins)
          .map((o) => normalizeOrigin(o))
          .filter((o): o is string => Boolean(o))
      )
    : resolveAllowedCorsOrigins(options?.env ?? process.env);

  return (req: Request, res: Response, next: NextFunction): void => {
    res.vary('Origin');

    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (!rawOrigin) {
      next();
      return;
    }

    const normalizedOrigin = normalizeOrigin(rawOrigin);
    const selfOrigin = getRequestSelfOrigin(req);
    const isAllowed = Boolean(
      normalizedOrigin &&
        (allowlist.has(normalizedOrigin) || (selfOrigin && normalizedOrigin === selfOrigin))
    );

    if (!isAllowed || !normalizedOrigin) {
      if (req.method === 'OPTIONS' || req.path === '/api' || req.path.startsWith('/api/')) {
        res.status(403).json({
          error: 'CORS policy: origin is not permitted.',
        });
        return;
      }
      next();
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', normalizedOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, X-Requested-With, X-Sentinel-Agent-Id, X-GOD-Ingest-Token, X-GOD-Timestamp, X-GOD-Request-Id, X-GOD-Signature, X-GOD-Tenant-Scope'
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After, Content-Disposition'
    );

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  };
}

const STATIC_ASSET_EXT_PATTERN = /\.[a-z0-9]{1,8}$/i;

/**
 * Mounts Express 4-compatible production static file serving and SPA history fallback:
 * - Serves built static files from `distPath`.
 * - Never masks unknown `/api/*` routes (returns JSON 404).
 * - Never returns `index.html` for missing static assets (`.js`, `.css`, `.png`, etc.).
 * - Serves `index.html` for all frontend client-side routes (`GET` / `HEAD`).
 */
export function mountProductionSpaFallback(app: Express, distPath: string): void {
  const indexHtmlPath = path.join(distPath, 'index.html');

  // Unmatched API endpoints always return JSON 404 (never index.html)
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use(express.static(distPath));

  // Valid Express 4 catch-all route for SPA client-side navigation
  app.get('*', (req: Request, res: Response) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      res.status(404).json({ error: 'API endpoint not found.' });
      return;
    }

    if (STATIC_ASSET_EXT_PATTERN.test(req.path)) {
      res.status(404).type('text/plain').send('Asset not found.');
      return;
    }

    res.sendFile(indexHtmlPath);
  });
}
