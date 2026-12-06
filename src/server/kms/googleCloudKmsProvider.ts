import { KeyManagementServiceClient } from '@google-cloud/kms';
import type { KmsCryptoKeyVersionState } from '../securityState/securityStateTypes.ts';
import {
  KMS_CRYPTO_KEY_RESOURCE_REGEX,
  KMS_CRYPTO_KEY_VERSION_RESOURCE_REGEX,
  type KmsDecryptResult,
  type KmsEncryptResult,
  type KmsKeyMetadata,
  type KmsKeyVersionInfo,
  type KmsProvider,
} from './kmsProvider.ts';

/**
 * Minimal structural interface matching the official `@google-cloud/kms`
 * `KeyManagementServiceClient` methods used by `GoogleCloudKmsProvider`.
 * Accepts either a real `KeyManagementServiceClient` or a deterministic mock for unit tests.
 */
export interface CloudKmsClientLike {
  getCryptoKey(request: { name: string }): Promise<[Record<string, unknown>]>;
  listCryptoKeyVersions(request: { parent: string }): Promise<[Array<Record<string, unknown>>]>;
  createCryptoKeyVersion(request: {
    parent: string;
    cryptoKeyVersion?: Record<string, unknown>;
  }): Promise<[Record<string, unknown>]>;
  updateCryptoKeyVersion(request: {
    cryptoKeyVersion: { name: string; state: string };
    updateMask: { paths: string[] };
  }): Promise<[Record<string, unknown>]>;
  updateCryptoKeyPrimaryVersion(request: {
    name: string;
    cryptoKeyVersionId: string;
  }): Promise<[Record<string, unknown>]>;
  destroyCryptoKeyVersion(request: { name: string }): Promise<[Record<string, unknown>]>;
  encrypt(request: {
    name: string;
    plaintext: Uint8Array | Buffer;
    additionalAuthenticatedData?: Uint8Array | Buffer;
  }): Promise<[Record<string, unknown>]>;
  decrypt(request: {
    name: string;
    ciphertext: Uint8Array | Buffer;
    additionalAuthenticatedData?: Uint8Array | Buffer;
  }): Promise<[Record<string, unknown>]>;
}

function parseProtoTimestamp(ts: unknown): string | undefined {
  if (!ts) return undefined;
  if (typeof ts === 'string') return ts;
  if (typeof ts === 'object' && ts !== null && 'seconds' in ts) {
    const sec = Number((ts as { seconds?: number | string }).seconds ?? 0);
    if (Number.isFinite(sec) && sec > 0) {
      return new Date(sec * 1000).toISOString();
    }
  }
  return undefined;
}

function normalizeKmsState(raw: unknown): KmsCryptoKeyVersionState {
  const s = String(raw || '').toUpperCase();
  switch (s) {
    case 'ENABLED':
      return 'ENABLED';
    case 'DISABLED':
      return 'DISABLED';
    case 'DESTROY_SCHEDULED':
      return 'DESTROY_SCHEDULED';
    case 'DESTROYED':
      return 'DESTROYED';
    case 'PENDING_GENERATION':
      return 'PENDING_GENERATION';
    default:
      return 'DISABLED';
  }
}

function extractVersionId(versionName: string): string {
  const match = /\/cryptoKeyVersions\/([0-9]+)$/.exec(versionName);
  if (!match) {
    throw new Error(`Invalid Google Cloud KMS CryptoKeyVersion resource name: "${versionName}".`);
  }
  return match[1];
}

function mapCryptoKeyVersion(raw: Record<string, unknown>): KmsKeyVersionInfo {
  const name = String(raw.name || '');
  if (!KMS_CRYPTO_KEY_VERSION_RESOURCE_REGEX.test(name)) {
    throw new Error(`Google Cloud KMS returned unexpected CryptoKeyVersion name: "${name}".`);
  }
  return {
    name,
    versionNumber: Number(extractVersionId(name)),
    state: normalizeKmsState(raw.state),
    algorithm: raw.algorithm ? String(raw.algorithm) : undefined,
    protectionLevel: raw.protectionLevel ? String(raw.protectionLevel) : undefined,
    createTimeIso: parseProtoTimestamp(raw.createTime),
    destroyTimeIso: parseProtoTimestamp(raw.destroyTime) ?? null,
  };
}

/**
 * Production Google Cloud KMS adapter built on `@google-cloud/kms`.
 *
 * Security invariants:
 * - Authenticates via Application Default Credentials / Cloud Run attached service account
 *   (never hardcodes or stores service-account private key JSON files).
 * - Validates key resource paths and key-version states before cryptographic operations.
 * - Never reports a KMS operation succeeded unless the Google Cloud KMS API confirms it.
 * - Guards against destroying active primary key versions.
 */
export class GoogleCloudKmsProvider implements KmsProvider {
  public readonly mode = 'google_cloud_kms' as const;
  public readonly keyResourceName: string;
  public readonly isProductionSafe = true;

  private readonly client: CloudKmsClientLike;

  constructor(options: { kmsKeyResource: string; client?: CloudKmsClientLike }) {
    const trimmed = (options.kmsKeyResource || '').trim();
    if (!trimmed) {
      throw new Error(
        'GOD_KMS_KEY_RESOURCE is required for GoogleCloudKmsProvider. Refusing silent downgrade.'
      );
    }
    if (!KMS_CRYPTO_KEY_RESOURCE_REGEX.test(trimmed)) {
      throw new Error(
        'Invalid GOD_KMS_KEY_RESOURCE format. Expected: projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>'
      );
    }

    this.keyResourceName = trimmed;
    this.client =
      options.client ?? (new KeyManagementServiceClient() as unknown as CloudKmsClientLike);
  }

  private assertBelongsToConfiguredKey(versionName: string): string {
    const trimmed = versionName.trim();
    if (!KMS_CRYPTO_KEY_VERSION_RESOURCE_REGEX.test(trimmed)) {
      throw new Error(`Invalid KMS CryptoKeyVersion resource name: "${versionName}".`);
    }
    const expectedPrefix = `${this.keyResourceName}/cryptoKeyVersions/`;
    if (!trimmed.startsWith(expectedPrefix)) {
      throw new Error(
        `KMS CryptoKeyVersion "${trimmed}" does not belong to configured key "${this.keyResourceName}".`
      );
    }
    return trimmed;
  }

  public async getKeyMetadata(): Promise<KmsKeyMetadata> {
    const [key] = await this.client.getCryptoKey({ name: this.keyResourceName });
    if (!key || typeof key.name !== 'string') {
      throw new Error(
        `Google Cloud KMS did not return valid metadata for "${this.keyResourceName}".`
      );
    }

    const primary =
      key.primary && typeof key.primary === 'object'
        ? (key.primary as Record<string, unknown>)
        : null;
    const rotationPeriod =
      key.rotationPeriod && typeof key.rotationPeriod === 'object' && 'seconds' in key.rotationPeriod
        ? Number((key.rotationPeriod as { seconds?: number | string }).seconds ?? 0)
        : null;

    return {
      name: String(key.name),
      purpose: String(key.purpose || 'UNKNOWN'),
      primaryVersionName: primary?.name ? String(primary.name) : null,
      primaryVersionState: primary?.state ? normalizeKmsState(primary.state) : null,
      createTimeIso: parseProtoTimestamp(key.createTime),
      rotationPeriodSeconds: rotationPeriod,
    };
  }

  public async verifyAvailability(): Promise<KmsKeyMetadata> {
    const meta = await this.getKeyMetadata();
    if (meta.purpose !== 'ENCRYPT_DECRYPT') {
      throw new Error(
        `Configured Google Cloud KMS key "${this.keyResourceName}" has purpose "${meta.purpose}", expected "ENCRYPT_DECRYPT".`
      );
    }
    if (!meta.primaryVersionName || meta.primaryVersionState !== 'ENABLED') {
      throw new Error(
        `Configured Google Cloud KMS key "${this.keyResourceName}" has no ENABLED primary version (state=${meta.primaryVersionState ?? 'NONE'}).`
      );
    }
    return meta;
  }

  public async listKeyVersions(): Promise<KmsKeyVersionInfo[]> {
    const [versions] = await this.client.listCryptoKeyVersions({
      parent: this.keyResourceName,
    });
    return (versions || [])
      .map((v) => mapCryptoKeyVersion(v))
      .sort((a, b) => b.versionNumber - a.versionNumber);
  }

  public async createKeyVersion(options?: { makePrimary?: boolean }): Promise<KmsKeyVersionInfo> {
    // 1. Verify configured key exists and is ENCRYPT_DECRYPT before creating a version
    const meta = await this.getKeyMetadata();
    if (meta.purpose !== 'ENCRYPT_DECRYPT') {
      throw new Error(
        `Cannot rotate KMS key "${this.keyResourceName}": unexpected purpose "${meta.purpose}".`
      );
    }

    // 2. Create a new CryptoKeyVersion in Google Cloud KMS
    const [created] = await this.client.createCryptoKeyVersion({
      parent: this.keyResourceName,
      cryptoKeyVersion: { state: 'ENABLED' },
    });
    const createdInfo = mapCryptoKeyVersion(created);

    // 3. Promote to primary version once ENABLED (keeping previous versions ENABLED for decryption)
    if (options?.makePrimary !== false && createdInfo.state === 'ENABLED') {
      const versionId = extractVersionId(createdInfo.name);
      await this.client.updateCryptoKeyPrimaryVersion({
        name: this.keyResourceName,
        cryptoKeyVersionId: versionId,
      });
    }

    return createdInfo;
  }

  public async enableKeyVersion(versionName: string): Promise<KmsKeyVersionInfo> {
    const validated = this.assertBelongsToConfiguredKey(versionName);
    const [updated] = await this.client.updateCryptoKeyVersion({
      cryptoKeyVersion: { name: validated, state: 'ENABLED' },
      updateMask: { paths: ['state'] },
    });
    const info = mapCryptoKeyVersion(updated);
    if (info.state !== 'ENABLED') {
      throw new Error(
        `Google Cloud KMS did not confirm ENABLED state for "${validated}" (returned state=${info.state}).`
      );
    }
    return info;
  }

  public async disableKeyVersion(versionName: string): Promise<KmsKeyVersionInfo> {
    const validated = this.assertBelongsToConfiguredKey(versionName);
    const [updated] = await this.client.updateCryptoKeyVersion({
      cryptoKeyVersion: { name: validated, state: 'DISABLED' },
      updateMask: { paths: ['state'] },
    });
    const info = mapCryptoKeyVersion(updated);
    if (info.state !== 'DISABLED') {
      throw new Error(
        `Google Cloud KMS did not confirm DISABLED state for "${validated}" (returned state=${info.state}).`
      );
    }
    return info;
  }

  public async scheduleKeyVersionDestruction(versionName: string): Promise<KmsKeyVersionInfo> {
    const validated = this.assertBelongsToConfiguredKey(versionName);

    // Safety guard: never schedule destruction of the currently active primary key version
    const meta = await this.getKeyMetadata();
    if (meta.primaryVersionName === validated) {
      throw new Error(
        `Refusing to schedule destruction of primary KMS key version "${validated}". Rotate to a new primary version and complete re-encryption migration first.`
      );
    }

    const [destroyed] = await this.client.destroyCryptoKeyVersion({ name: validated });
    const info = mapCryptoKeyVersion(destroyed);
    if (info.state !== 'DESTROY_SCHEDULED' && info.state !== 'DESTROYED') {
      throw new Error(
        `Google Cloud KMS did not confirm DESTROY_SCHEDULED state for "${validated}" (returned state=${info.state}).`
      );
    }
    return info;
  }

  public async encrypt(params: {
    plaintext: Buffer;
    aad: Buffer;
  }): Promise<KmsEncryptResult> {
    const [result] = await this.client.encrypt({
      name: this.keyResourceName,
      plaintext: params.plaintext,
      additionalAuthenticatedData: params.aad,
    });
    if (!result || !result.ciphertext) {
      throw new Error('Google Cloud KMS returned empty ciphertext when wrapping DEK.');
    }
    const usedVersionName =
      typeof result.name === 'string' && result.name.trim()
        ? result.name.trim()
        : this.keyResourceName;

    return {
      ciphertext: Buffer.from(result.ciphertext as Uint8Array),
      cryptoKeyVersionName: usedVersionName,
    };
  }

  public async decrypt(params: {
    ciphertext: Buffer;
    aad: Buffer;
    keyVersionName?: string | null;
  }): Promise<KmsDecryptResult> {
    // If the envelope records a specific CryptoKeyVersion, verify its state before decrypting
    if (params.keyVersionName && KMS_CRYPTO_KEY_VERSION_RESOURCE_REGEX.test(params.keyVersionName)) {
      const versions = await this.listKeyVersions();
      const target = versions.find((v) => v.name === params.keyVersionName);
      if (target && target.state !== 'ENABLED') {
        throw new Error(
          `Refusing KMS decrypt: CryptoKeyVersion "${target.name}" is in state "${target.state}".`
        );
      }
    }

    const [result] = await this.client.decrypt({
      name: this.keyResourceName,
      ciphertext: params.ciphertext,
      additionalAuthenticatedData: params.aad,
    });
    if (!result || !result.plaintext) {
      throw new Error('Google Cloud KMS returned empty plaintext when unwrapping DEK.');
    }

    return {
      plaintext: Buffer.from(result.plaintext as Uint8Array),
      usedKeyVersionName: params.keyVersionName || this.keyResourceName,
    };
  }
}
