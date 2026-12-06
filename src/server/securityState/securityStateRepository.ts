import { getApp, getApps, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import firebaseConfig from '../../../firebase-applet-config.json' with { type: 'json' };
import { DevelopmentSecurityStateRepository } from './developmentSecurityStateRepository.ts';
import {
  FirestoreSecurityStateRepository,
  type FirestoreClientLike,
} from './firestoreSecurityStateRepository.ts';
import {
  PostgresSecurityStateRepository,
  type PgQueryable,
} from './postgresSecurityStateRepository.ts';
import type { SecurityStateBackendKind, SecurityStateStore } from './securityStateTypes.ts';

export interface SecurityStateFactoryOptions {
  nodeEnv?: string;
  backend?: SecurityStateBackendKind | 'auto';
  env?: NodeJS.ProcessEnv;
  pgPool?: PgQueryable;
  firestoreClient?: FirestoreClientLike;
}

function hasPostgresEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.SQL_HOST?.trim() && env.SQL_DB_NAME?.trim() && env.SQL_USER?.trim()
  );
}

function createAdminFirestoreClient(): FirestoreClientLike {
  if (!firebaseConfig.projectId || firebaseConfig.projectId === 'remixed-project-id') {
    throw new Error('Firebase projectId is missing in firebase-applet-config.json.');
  }
  const app = getApps().length
    ? getApp()
    : initializeAdminApp({ projectId: firebaseConfig.projectId });
  const dbId = firebaseConfig.firestoreDatabaseId?.trim();
  const db = dbId && dbId !== '(default)' ? getFirestore(app, dbId) : getFirestore(app);
  return db as unknown as FirestoreClientLike;
}

/**
 * Resolves and constructs the SecurityStateStore according to the free-first
 * infrastructure policy and strict production fail-closed guarantees:
 *
 * - In production (`NODE_ENV === 'production'`):
 *   - NEVER allows `development_memory` or silent in-memory fallback.
 *   - Requires an explicitly configured durable backend (`postgres` via existing Cloud SQL
 *     or `firestore` on a user-owned GCP project with IAM permissions).
 * - In development/test:
 *   - Prefers existing provisioned PostgreSQL when configured unless overridden.
 *   - Supports isolated `DevelopmentSecurityStateRepository` for local/unit testing.
 */
export function createSecurityStateStore(
  options?: SecurityStateFactoryOptions
): SecurityStateStore {
  const env = options?.env ?? process.env;
  const nodeEnv = (options?.nodeEnv ?? env.NODE_ENV ?? 'development').trim();
  const requestedRaw = (
    options?.backend ??
    env.GOD_SECURITY_STATE_BACKEND ??
    'auto'
  )
    .trim()
    .toLowerCase();

  if (requestedRaw === 'development_memory' || requestedRaw === 'development' || requestedRaw === 'memory') {
    if (nodeEnv === 'production') {
      throw new Error(
        'Refusing to start in production with development_memory security state. Configure PostgreSQL (SQL_HOST/SQL_DB_NAME/SQL_USER/SQL_PASSWORD) or an IAM-authorized Firestore backend.'
      );
    }
    return new DevelopmentSecurityStateRepository({ nodeEnv });
  }

  if (requestedRaw === 'firestore') {
    const client = options?.firestoreClient ?? createAdminFirestoreClient();
    return new FirestoreSecurityStateRepository(client);
  }

  if (requestedRaw === 'postgres') {
    if (!options?.pgPool && !hasPostgresEnv(env)) {
      throw new Error(
        'GOD_SECURITY_STATE_BACKEND=postgres requested, but SQL_HOST/SQL_DB_NAME/SQL_USER environment variables are missing.'
      );
    }
    return new PostgresSecurityStateRepository({ pool: options?.pgPool });
  }

  // Auto-selection:
  // 1. Existing provisioned PostgreSQL (Cloud SQL Developer Edition / Production Cloud SQL)
  if (options?.pgPool || hasPostgresEnv(env)) {
    return new PostgresSecurityStateRepository({ pool: options?.pgPool });
  }

  // 2. Explicit Firestore client or Firestore Emulator
  if (options?.firestoreClient || env.FIRESTORE_EMULATOR_HOST?.trim()) {
    const client = options?.firestoreClient ?? createAdminFirestoreClient();
    return new FirestoreSecurityStateRepository(client);
  }

  // 3. Production MUST fail closed — never silently fall back to process-local memory
  if (nodeEnv === 'production') {
    throw new Error(
      'No durable shared security state store is configured for production. Refusing silent fallback to in-memory storage. Configure Cloud SQL PostgreSQL (SQL_HOST, SQL_DB_NAME, SQL_USER, SQL_PASSWORD) or set GOD_SECURITY_STATE_BACKEND=firestore on a user-owned GCP project.'
    );
  }

  // 4. Development/test fallback (explicitly labeled non-durable adapter)
  return new DevelopmentSecurityStateRepository({ nodeEnv });
}

let singletonStore: SecurityStateStore | null = null;

export async function initializeSecurityStateStore(
  options?: SecurityStateFactoryOptions
): Promise<SecurityStateStore> {
  const store = createSecurityStateStore(options);
  const env = options?.env ?? process.env;
  const nodeEnv = (options?.nodeEnv ?? env.NODE_ENV ?? 'development').trim();

  if (nodeEnv === 'production') {
    if (!store.isDurableSharedStore) {
      throw new Error(
        'Production security state initialization failed: non-durable store is prohibited in production.'
      );
    }
    const health = await store.healthCheck();
    if (!health.ok) {
      throw new Error(`Production security state health check failed: ${health.detail}`);
    }
  } else if (store.isDurableSharedStore) {
    const health = await store.healthCheck();
    if (!health.ok) {
      throw new Error(`Security state backend (${store.backendKind}) health check failed: ${health.detail}`);
    }
  }

  singletonStore = store;
  return store;
}

export function getSecurityStateStore(): SecurityStateStore {
  if (!singletonStore) {
    singletonStore = createSecurityStateStore();
  }
  return singletonStore;
}

export function resetSecurityStateStoreForTesting(): void {
  singletonStore = null;
}
