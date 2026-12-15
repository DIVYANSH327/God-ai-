import crypto from 'node:crypto';
import path from 'node:path';
import { resolveRuntimeDir } from '../../cli/runtimeState.ts';
import type {
  ConnectionType,
  ServerAdapter,
  ServerPlatform,
  ServerTarget,
} from './adapterTypes.ts';
import { DockerServerAdapter } from './dockerServerAdapter.ts';
import { FutureCloudServerAdapter } from './futureCloudAdapter.ts';
import { detectLocalPlatform, LocalServerAdapter } from './localServerAdapter.ts';
import { SshServerAdapter } from './sshServerAdapter.ts';

const VALID_PLATFORMS = new Set<ServerPlatform>([
  'windows',
  'linux',
  'macos',
  'docker',
  'kubernetes',
]);

const VALID_CONNECTIONS = new Set<ConnectionType>([
  'local',
  'ssh',
  'container',
  'future-cloud',
]);

export interface RegisterTargetInput {
  id?: string;
  name: string;
  platform: ServerPlatform;
  connectionType: ConnectionType;
  authorized: boolean;
  credentialRef?: string;
  allowedPaths: string[];
  host?: string;
  port?: number;
  sshUser?: string;
  knownHostsPath?: string;
  containerName?: string;
  healthUrl?: string;
  ownerUid?: string;
}

export class ServerTargetRegistry {
  private readonly targets = new Map<string, ServerTarget>();
  private readonly adapters: Map<string, ServerAdapter>;

  constructor(options?: {
    projectRoot?: string;
    env?: NodeJS.ProcessEnv;
    customAdapters?: Partial<Record<string, ServerAdapter>>;
  }) {
    const projectRoot = path.resolve(options?.projectRoot ?? process.cwd());
    const env = options?.env ?? process.env;
    const runtimeDir = resolveRuntimeDir({ env });
    const localPlatform = detectLocalPlatform();
    const localPort = Number.parseInt(env.PORT || '3000', 10) || 3000;

    this.adapters = new Map<string, ServerAdapter>([
      ['windows:local', options?.customAdapters?.['windows:local'] ?? new LocalServerAdapter({ platformOverride: 'windows', projectRoot, env })],
      ['linux:local', options?.customAdapters?.['linux:local'] ?? new LocalServerAdapter({ platformOverride: 'linux', projectRoot, env })],
      ['macos:local', options?.customAdapters?.['macos:local'] ?? new LocalServerAdapter({ platformOverride: 'macos', projectRoot, env })],
      ['linux:ssh', options?.customAdapters?.['linux:ssh'] ?? new SshServerAdapter()],
      ['docker:container', options?.customAdapters?.['docker:container'] ?? new DockerServerAdapter()],
      ['kubernetes:future-cloud', options?.customAdapters?.['kubernetes:future-cloud'] ?? new FutureCloudServerAdapter()],
    ]);

    // Auto-register the local GOD-X workstation target scoped strictly to projectRoot & runtimeDir
    this.targets.set('local-godx-host', {
      id: 'local-godx-host',
      name: `Local GOD-X Host (${localPlatform})`,
      platform: localPlatform,
      connectionType: 'local',
      authorized: true,
      allowedPaths: [projectRoot, runtimeDir],
      host: '127.0.0.1',
      port: localPort,
      healthUrl: `http://127.0.0.1:${localPort}/api/health`,
      createdAtIso: new Date().toISOString(),
    });
  }

  public registerAdapter(key: string, adapter: ServerAdapter): void {
    this.adapters.set(key, adapter);
  }

  public resolveAdapter(target: ServerTarget): ServerAdapter {
    const key = `${target.platform}:${target.connectionType}`;
    const adapter = this.adapters.get(key);
    if (!adapter) {
      throw new Error(`No server adapter is implemented for ${key}.`);
    }
    return adapter;
  }

  public listTargets(ownerUid?: string): ServerTarget[] {
    return Array.from(this.targets.values()).filter(
      (t) => !t.ownerUid || !ownerUid || t.ownerUid === ownerUid
    );
  }

  public getTarget(id: string): ServerTarget | null {
    return this.targets.get(id) ?? null;
  }

  public registerTarget(input: RegisterTargetInput): ServerTarget {
    if (!input.name || typeof input.name !== 'string' || input.name.trim().length < 2) {
      throw new Error('Target name must be at least 2 characters.');
    }
    if (!VALID_PLATFORMS.has(input.platform)) {
      throw new Error(`Unsupported platform: ${String(input.platform)}`);
    }
    if (!VALID_CONNECTIONS.has(input.connectionType)) {
      throw new Error(`Unsupported connectionType: ${String(input.connectionType)}`);
    }
    if (!Array.isArray(input.allowedPaths) || input.allowedPaths.length === 0) {
      throw new Error('Target must declare at least one explicit allowedPaths entry.');
    }
    const cleanPaths = input.allowedPaths
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0 && !p.includes('\0'))
      .map((p) => p.trim())
      .slice(0, 10);
    if (cleanPaths.length === 0) {
      throw new Error('allowedPaths must contain valid non-empty paths.');
    }
    if (input.connectionType === 'ssh' && (!input.host || !input.credentialRef)) {
      throw new Error('SSH targets require both host and credentialRef.');
    }

    const id =
      input.id && /^[a-zA-Z0-9._-]{2,64}$/.test(input.id)
        ? input.id
        : `srv-${input.platform}-${crypto.randomBytes(4).toString('hex')}`;

    const record: ServerTarget = {
      id,
      name: input.name.trim().slice(0, 80),
      platform: input.platform,
      connectionType: input.connectionType,
      authorized: Boolean(input.authorized),
      credentialRef: input.credentialRef?.trim().slice(0, 120),
      allowedPaths: cleanPaths,
      host: input.host?.trim().slice(0, 253),
      port: input.port,
      sshUser: input.sshUser?.trim().slice(0, 64),
      knownHostsPath: input.knownHostsPath?.trim().slice(0, 240),
      containerName: input.containerName?.trim().slice(0, 128),
      healthUrl: input.healthUrl?.trim().slice(0, 256),
      ownerUid: input.ownerUid,
      createdAtIso: new Date().toISOString(),
    };

    this.targets.set(record.id, record);
    return record;
  }
}

export const defaultServerTargetRegistry = new ServerTargetRegistry();
