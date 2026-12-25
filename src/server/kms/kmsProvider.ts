import crypto from 'node:crypto';
import type { KmsMode } from '../../shared/quantumShieldTypes.ts';
import type { KmsCryptoKeyVersionState } from '../securityState/securityStateTypes.ts';

export const KMS_CRYPTO_KEY_RESOURCE_REGEX =
  /^projects\/[a-zA-Z0-9._:-]{3,64}\/locations\/[a-z0-9-]{2,40}\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63}$/;

export const KMS_CRYPTO_KEY_VERSION_RESOURCE_REGEX =
  /^projects\/[a-zA-Z0-9._:-]{3,64}\/locations\/[a-z0-9-]{2,40}\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63}\/cryptoKeyVersions\/[0-9]+$/;

export interface KmsKeyMetadata {
  name: string;
  purpose: string;
  primaryVersionName: string | null;
  primaryVersionState: KmsCryptoKeyVersionState | null;
  createTimeIso?: string;
  rotationPeriodSeconds?: number | null;
}

export interface KmsKeyVersionInfo {
  name: string;
  versionNumber: number;
  state: KmsCryptoKeyVersionState;
  algorithm?: string;
  protectionLevel?: string;
  createTimeIso?: string;
  destroyTimeIso?: string | null;
}

export interface KmsEncryptResult {
  ciphertext: Buffer;
  cryptoKeyVersionName: string;
  dekIv?: Buffer;
  dekAuthTag?: Buffer;
}

export interface KmsDecryptResult {
  plaintext: Buffer;
  usedKeyVersionName: string;
}

export interface KmsProvider {
  readonly mode: KmsMode;
  readonly keyResourceName: string | null;
  readonly isProductionSafe: boolean;

  verifyAvailability(): Promise<KmsKeyMetadata>;
  getKeyMetadata(): Promise<KmsKeyMetadata>;
  listKeyVersions(): Promise<KmsKeyVersionInfo[]>;
  createKeyVersion(options?: { makePrimary?: boolean }): Promise<KmsKeyVersionInfo>;
  enableKeyVersion(versionName: string): Promise<KmsKeyVersionInfo>;
  disableKeyVersion(versionName: string): Promise<KmsKeyVersionInfo>;
  scheduleKeyVersionDestruction(versionName: string): Promise<KmsKeyVersionInfo>;
  encrypt(params: {
    plaintext: Buffer;
    aad: Buffer;
    keyVersionNumber?: number;
  }): Promise<KmsEncryptResult>;
  decrypt(params: {
    ciphertext: Buffer;
    aad: Buffer;
    keyVersionNumber?: number;
    keyVersionName?: string | null;
    dekIv?: Buffer;
    dekAuthTag?: Buffer;
  }): Promise<KmsDecryptResult>;
}

const AES_GCM_IV_BYTES = 12;
const AES_GCM_AUTH_TAG_BYTES = 16;

/**
 * Explicitly isolated development-only local KEK provider.
 *
 * SECURITY INVARIANT:
 * - Strictly prohibited when NODE_ENV === 'production'.
 * - Uses HKDF-SHA-384 derived ephemeral KEKs in process memory only for local dev/unit testing
 *   when no Google Cloud KMS resource is configured.
 */
export class DevelopmentKmsProvider implements KmsProvider {
  public readonly mode = 'ephemeral_dev_kek' as const;
  public readonly keyResourceName = null;
  public readonly isProductionSafe = false;

  private readonly masterSeed: Buffer;
  private readonly versions = new Map<
    number,
    { info: KmsKeyVersionInfo; kekBytes: Buffer | null }
  >();
  private primaryVersionNumber = 1;

  constructor(options?: { nodeEnv?: string; masterSeedHex?: string }) {
    const nodeEnv = (options?.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim();
    if (nodeEnv === 'production') {
      throw new Error(
        'DevelopmentKmsProvider is forbidden in production. Configure GOD_KMS_KEY_RESOURCE with Google Cloud KMS.'
      );
    }

    const rawSeed = (options?.masterSeedHex ?? process.env.GOD_SHIELD_MASTER_SEED ?? '').trim();
    if (rawSeed && /^[a-fA-F0-9]{64,128}$/.test(rawSeed)) {
      this.masterSeed = Buffer.from(rawSeed, 'hex');
    } else {
      this.masterSeed = crypto.randomBytes(32);
    }

    this.ensureLocalVersion(1);
  }

  private deriveKek(versionNumber: number): Buffer {
    const salt = Buffer.from(`god-quantum-shield-kek-salt-v${versionNumber}`, 'utf8');
    const info = Buffer.from(`god-x:quantum-shield:v1:envelope-kek:kv${versionNumber}`, 'utf8');
    return Buffer.from(crypto.hkdfSync('sha384', this.masterSeed, salt, info, 32));
  }

  private ensureLocalVersion(versionNumber: number): {
    info: KmsKeyVersionInfo;
    kekBytes: Buffer | null;
  } {
    const existing = this.versions.get(versionNumber);
    if (existing) return existing;
    const entry = {
      info: {
        name: `local-dev-kek/cryptoKeyVersions/${versionNumber}`,
        versionNumber,
        state: 'ENABLED' as KmsCryptoKeyVersionState,
        algorithm: 'AES_256_GCM_EPHEMERAL_DEV',
        protectionLevel: 'SOFTWARE_EPHEMERAL_DEV',
        createTimeIso: new Date().toISOString(),
        destroyTimeIso: null,
      },
      kekBytes: this.deriveKek(versionNumber),
    };
    this.versions.set(versionNumber, entry);
    return entry;
  }

  private parseVersionNumber(versionName: string): number {
    const match = /\/cryptoKeyVersions\/([0-9]+)$/.exec(versionName);
    if (!match) {
      throw new Error(`Invalid local dev key version name: "${versionName}".`);
    }
    return Number(match[1]);
  }

  public async verifyAvailability(): Promise<KmsKeyMetadata> {
    return this.getKeyMetadata();
  }

  public async getKeyMetadata(): Promise<KmsKeyMetadata> {
    const primary = this.ensureLocalVersion(this.primaryVersionNumber);
    return {
      name: 'local-dev-kek',
      purpose: 'ENCRYPT_DECRYPT',
      primaryVersionName: primary.info.name,
      primaryVersionState: primary.info.state,
      createTimeIso: primary.info.createTimeIso,
      rotationPeriodSeconds: null,
    };
  }

  public async listKeyVersions(): Promise<KmsKeyVersionInfo[]> {
    return Array.from(this.versions.values())
      .map((v) => ({ ...v.info }))
      .sort((a, b) => b.versionNumber - a.versionNumber);
  }

  public async createKeyVersion(options?: { makePrimary?: boolean }): Promise<KmsKeyVersionInfo> {
    const maxVersion = Array.from(this.versions.keys()).reduce((m, n) => Math.max(m, n), 0);
    const nextNumber = maxVersion + 1;
    const entry = this.ensureLocalVersion(nextNumber);
    if (options?.makePrimary !== false) {
      this.primaryVersionNumber = nextNumber;
    }
    return { ...entry.info };
  }

  public async enableKeyVersion(versionName: string): Promise<KmsKeyVersionInfo> {
    const num = this.parseVersionNumber(versionName);
    const entry = this.versions.get(num);
    if (!entry) throw new Error(`Local key version v${num} not found.`);
    if (entry.info.state === 'DESTROYED' || entry.info.state === 'DESTROY_SCHEDULED') {
      throw new Error(`Local key version v${num} is scheduled for destruction or destroyed.`);
    }
    entry.info.state = 'ENABLED';
    if (!entry.kekBytes) {
      entry.kekBytes = this.deriveKek(num);
    }
    return { ...entry.info };
  }

  public async disableKeyVersion(versionName: string): Promise<KmsKeyVersionInfo> {
    const num = this.parseVersionNumber(versionName);
    const entry = this.versions.get(num);
    if (!entry) throw new Error(`Local key version v${num} not found.`);
    entry.info.state = 'DISABLED';
    if (entry.kekBytes) {
      entry.kekBytes.fill(0);
      entry.kekBytes = null;
    }
    return { ...entry.info };
  }

  public async scheduleKeyVersionDestruction(versionName: string): Promise<KmsKeyVersionInfo> {
    const num = this.parseVersionNumber(versionName);
    const entry = this.versions.get(num);
    if (!entry) throw new Error(`Local key version v${num} not found.`);
    if (num === this.primaryVersionNumber && entry.info.state === 'ENABLED') {
      throw new Error('Refusing to schedule destruction of the active primary key version.');
    }
    entry.info.state = 'DESTROY_SCHEDULED';
    entry.info.destroyTimeIso = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    if (entry.kekBytes) {
      entry.kekBytes.fill(0);
      entry.kekBytes = null;
    }
    return { ...entry.info };
  }

  public async encrypt(params: {
    plaintext: Buffer;
    aad: Buffer;
    keyVersionNumber?: number;
  }): Promise<KmsEncryptResult> {
    const ver = params.keyVersionNumber ?? this.primaryVersionNumber;
    const entry = this.ensureLocalVersion(ver);
    if (entry.info.state !== 'ENABLED' || !entry.kekBytes) {
      throw new Error(`Local KEK version v${ver} is not ENABLED (state=${entry.info.state}).`);
    }
    const dekIv = crypto.randomBytes(AES_GCM_IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', entry.kekBytes, dekIv, {
      authTagLength: AES_GCM_AUTH_TAG_BYTES,
    });
    cipher.setAAD(params.aad);
    const ciphertext = Buffer.concat([cipher.update(params.plaintext), cipher.final()]);
    const dekAuthTag = cipher.getAuthTag();
    return {
      ciphertext,
      cryptoKeyVersionName: entry.info.name,
      dekIv,
      dekAuthTag,
    };
  }

  public async decrypt(params: {
    ciphertext: Buffer;
    aad: Buffer;
    keyVersionNumber?: number;
    keyVersionName?: string | null;
    dekIv?: Buffer;
    dekAuthTag?: Buffer;
  }): Promise<KmsDecryptResult> {
    const ver =
      params.keyVersionNumber ??
      (params.keyVersionName ? this.parseVersionNumber(params.keyVersionName) : this.primaryVersionNumber);
    const entry = this.versions.get(ver);
    if (!entry || entry.info.state !== 'ENABLED' || !entry.kekBytes) {
      throw new Error(`Local KEK version v${ver} is disabled, revoked, or unavailable.`);
    }
    if (!params.dekIv || params.dekIv.length !== AES_GCM_IV_BYTES) {
      throw new Error(
        `Invalid DEK AES-256-GCM IV length: expected ${AES_GCM_IV_BYTES} bytes, received ${params.dekIv?.length ?? 0} bytes.`
      );
    }
    if (!params.dekAuthTag || params.dekAuthTag.length !== AES_GCM_AUTH_TAG_BYTES) {
      throw new Error(
        `Invalid DEK AES-256-GCM authentication tag length: expected ${AES_GCM_AUTH_TAG_BYTES} bytes, received ${params.dekAuthTag?.length ?? 0} bytes.`
      );
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', entry.kekBytes, params.dekIv, {
      authTagLength: AES_GCM_AUTH_TAG_BYTES,
    });
    decipher.setAAD(params.aad);
    decipher.setAuthTag(params.dekAuthTag);
    const plaintext = Buffer.concat([decipher.update(params.ciphertext), decipher.final()]);
    return {
      plaintext,
      usedKeyVersionName: entry.info.name,
    };
  }
}

/**
 * Software KEK fallback provider intended strictly for managed Cloud Run container runtimes
 * (such as AI Studio hosting) where Google Cloud KMS (`GOD_KMS_KEY_RESOURCE`) is not provisioned
 * by the platform. Reports `isProductionSafe = false` and `mode = 'ephemeral_dev_kek'` so status
 * endpoints accurately show `cloudKmsConfigured: false` and `kmsBackedRecovery: false`.
 */
export class ManagedSoftwareKekProvider extends DevelopmentKmsProvider {
  constructor(options?: { masterSeedHex?: string }) {
    super({ nodeEnv: 'development', masterSeedHex: options?.masterSeedHex });
  }
}

