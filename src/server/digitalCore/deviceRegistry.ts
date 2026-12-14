import crypto from 'node:crypto';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  digitalCoreDeviceEnrollmentTokens,
  digitalCoreDevices,
} from '../../db/schema.ts';
import { recordDigitalCoreAudit, scrubAuditObject } from './auditLedger.ts';
import { revokeAllPermissionsForPrincipal } from './identityPermissionCore.ts';
import {
  ALLOWED_DEVICE_PERMISSION_SCOPES,
  SUPPORTED_DEVICE_TYPES,
  type AuthorizedDeviceRecord,
  type DeviceAuthMethod,
  type DeviceConnectionStatus,
  type DeviceRegistrationStatus,
  type DigitalCoreDeviceType,
} from './types.ts';

const PROHIBITED_CAPABILITY_PATTERN =
  /\b(auto_file_access|auto_camera|auto_mic|unrestricted_shell|physical_actuate|hardware_override|root_exec)\b/i;

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function timingSafeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function mapDeviceRow(row: typeof digitalCoreDevices.$inferSelect): AuthorizedDeviceRecord {
  const safeParseArray = (raw: string): string[] => {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === 'string')
        : [];
    } catch {
      return [];
    }
  };
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(row.metadataJson || '{}') as Record<string, unknown>;
  } catch {
    metadata = {};
  }

  return {
    id: row.id,
    tenantId: row.tenantId,
    displayName: row.displayName,
    deviceType: row.deviceType as DigitalCoreDeviceType,
    capabilities: safeParseArray(row.capabilitiesJson),
    connectionStatus: row.connectionStatus as DeviceConnectionStatus,
    registrationStatus: row.registrationStatus as DeviceRegistrationStatus,
    permissionScope: safeParseArray(row.permissionScopeJson),
    authMethod: row.authMethod as DeviceAuthMethod,
    credentialPrefix: row.credentialPrefix,
    certificateRef: row.certificateRef,
    credentialExpiresAt: row.credentialExpiresAt.toISOString(),
    enrolledBy: row.enrolledBy,
    enrolledAt: row.enrolledAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    revokedBy: row.revokedBy,
    revocationReason: row.revocationReason,
    lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
    metadata,
  };
}

function validateDeviceCapabilities(capabilities: unknown): string[] {
  if (!Array.isArray(capabilities)) return [];
  const clean: string[] = [];
  for (const item of capabilities.slice(0, 12)) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, 48);
    if (!trimmed) continue;
    if (PROHIBITED_CAPABILITY_PATTERN.test(trimmed)) {
      throw new Error(
        `Capability "${trimmed}" is prohibited in Phase 5 (no automatic personal-device access or hardware actuation).`
      );
    }
    if (!/^[a-zA-Z0-9_.:-]{2,48}$/.test(trimmed)) {
      throw new Error(`Invalid capability identifier "${trimmed}".`);
    }
    if (!clean.includes(trimmed)) clean.push(trimmed);
  }
  return clean;
}

function validateDevicePermissionScope(scopes: unknown): string[] {
  if (!Array.isArray(scopes)) return [];
  const clean: string[] = [];
  for (const item of scopes.slice(0, 8)) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!ALLOWED_DEVICE_PERMISSION_SCOPES.has(trimmed)) {
      throw new Error(
        `Device permission scope "${trimmed}" is not allowed. Allowed least-privilege scopes: ${Array.from(ALLOWED_DEVICE_PERMISSION_SCOPES).join(', ')}.`
      );
    }
    if (!clean.includes(trimmed)) clean.push(trimmed);
  }
  return clean;
}

/**
 * Issues a single-use, time-bounded enrollment authorization token for a specific
 * device class and least-privilege scope. Requires explicit owner/admin authorization.
 * Plaintext token is returned ONCE and only its SHA-256 hash is persisted.
 */
export async function createDeviceEnrollmentToken(input: {
  tenantId: string;
  authorizedBy: string;
  isAdmin: boolean;
  displayName: string;
  deviceType: string;
  capabilities?: unknown;
  permissionScope?: unknown;
  authMethod?: DeviceAuthMethod;
  ttlMinutes?: number;
  credentialTtlHours?: number;
  correlationId?: string;
}): Promise<{
  tokenId: string;
  plainEnrollmentToken: string;
  tokenPrefix: string;
  expiresAt: string;
  deviceType: DigitalCoreDeviceType;
  permissionScope: string[];
}> {
  const deviceType = String(input.deviceType || '').trim() as DigitalCoreDeviceType;
  if (!SUPPORTED_DEVICE_TYPES.has(deviceType)) {
    throw new Error(
      `Unsupported deviceType "${deviceType}". Supported types: ${Array.from(SUPPORTED_DEVICE_TYPES).join(', ')}.`
    );
  }

  const displayName = String(input.displayName || '').trim().slice(0, 80);
  if (displayName.length < 2) {
    throw new Error('displayName must be at least 2 characters.');
  }

  const capabilities = validateDeviceCapabilities(input.capabilities ?? []);
  const permissionScope = validateDevicePermissionScope(input.permissionScope ?? []);
  const authMethod: DeviceAuthMethod =
    input.authMethod === 'mtls_cert_sha256' ? 'mtls_cert_sha256' : 'device_token_sha256';

  const ttlMinutes = Number.isFinite(input.ttlMinutes)
    ? Math.max(1, Math.min(24 * 60, Number(input.ttlMinutes)))
    : 15;
  const credentialTtlHours = Number.isFinite(input.credentialTtlHours)
    ? Math.max(1, Math.min(24 * 90, Math.round(Number(input.credentialTtlHours))))
    : 24 * 30;

  const plainEnrollmentToken = `god_enr_${crypto.randomBytes(24).toString('hex')}`;
  const tokenHash = sha256Hex(plainEnrollmentToken);
  const tokenPrefix = plainEnrollmentToken.slice(0, 14);
  const tokenId = `dcenr-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + Math.round(ttlMinutes * 60_000));

  await db.insert(digitalCoreDeviceEnrollmentTokens).values({
    id: tokenId,
    tenantId: input.tenantId,
    tokenHash,
    tokenPrefix,
    displayName,
    deviceType,
    capabilitiesJson: JSON.stringify(capabilities),
    permissionScopeJson: JSON.stringify(permissionScope),
    authMethod,
    credentialTtlHours,
    authorizedBy: input.authorizedBy.slice(0, 120),
    expiresAt,
    createdAt: now,
  });

  await recordDigitalCoreAudit({
    category: 'device',
    eventType: 'DEVICE_ENROLLMENT_AUTHORIZED',
    severity: 'info',
    tenantId: input.tenantId,
    actor: input.authorizedBy,
    actorType: input.isAdmin ? 'admin' : 'user',
    target: `device-enrollment:${deviceType}:${displayName}`,
    correlationId: input.correlationId ?? null,
    outcome: 'allow',
    detail: `Authorized single-use device enrollment token ${tokenId} (${deviceType}, scopes=${permissionScope.join(',') || 'none'}, ttlMin=${ttlMinutes}).`,
  });

  return {
    tokenId,
    plainEnrollmentToken,
    tokenPrefix,
    expiresAt: expiresAt.toISOString(),
    deviceType,
    permissionScope,
  };
}

/**
 * Atomically redeems an explicit owner-authorized enrollment token to register a device.
 * Conditional UPDATE (`WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()`)
 * guarantees concurrent redemption attempts cannot create duplicate devices.
 */
export async function redeemDeviceEnrollmentToken(input: {
  enrollmentToken: string;
  certificateRef?: string;
  metadata?: Record<string, unknown>;
  correlationId?: string;
}): Promise<{
  device: AuthorizedDeviceRecord;
  plainDeviceCredential: string;
} | null> {
  const trimmedToken = String(input.enrollmentToken || '').trim();
  if (!trimmedToken || trimmedToken.length < 16) {
    return null;
  }

  const tokenHash = sha256Hex(trimmedToken);
  const deviceId = `dcdev-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date();

  const claimedRows = await db
    .update(digitalCoreDeviceEnrollmentTokens)
    .set({
      usedAt: now,
      usedByDeviceId: deviceId,
    })
    .where(
      and(
        eq(digitalCoreDeviceEnrollmentTokens.tokenHash, tokenHash),
        isNull(digitalCoreDeviceEnrollmentTokens.usedAt),
        isNull(digitalCoreDeviceEnrollmentTokens.revokedAt),
        gt(digitalCoreDeviceEnrollmentTokens.expiresAt, now)
      )
    )
    .returning();

  const claimed = claimedRows[0];
  if (!claimed) {
    await recordDigitalCoreAudit({
      category: 'device',
      eventType: 'DEVICE_ENROLLMENT_REJECTED',
      severity: 'warning',
      tenantId: null,
      actor: 'device-enroller',
      actorType: 'anonymous',
      target: 'device-enrollment',
      correlationId: input.correlationId ?? null,
      outcome: 'deny',
      detail: 'Rejected invalid, expired, revoked, or already-used device enrollment token.',
    });
    return null;
  }

  const plainDeviceCredential = `god_dev_${crypto.randomBytes(24).toString('hex')}`;
  const credentialHash = sha256Hex(plainDeviceCredential);
  const credentialPrefix = plainDeviceCredential.slice(0, 14);
  const credentialExpiresAt = new Date(
    now.getTime() + claimed.credentialTtlHours * 3600_000
  );

  const certRef =
    typeof input.certificateRef === 'string' && input.certificateRef.trim()
      ? input.certificateRef.trim().slice(0, 160)
      : null;

  if (claimed.authMethod === 'mtls_cert_sha256' && (!certRef || !/^sha256:[a-f0-9]{64}$/i.test(certRef))) {
    // Roll back token claim? Better: fail cleanly; token was consumed to prevent oracle abuse
    throw new Error('Valid mTLS certificate SHA-256 fingerprint (sha256:<64-hex>) is required.');
  }

  const safeMeta = scrubAuditObject(input.metadata || {});

  await db.insert(digitalCoreDevices).values({
    id: deviceId,
    tenantId: claimed.tenantId,
    displayName: claimed.displayName,
    deviceType: claimed.deviceType,
    capabilitiesJson: claimed.capabilitiesJson,
    connectionStatus: 'registered',
    registrationStatus: 'active',
    permissionScopeJson: claimed.permissionScopeJson,
    authMethod: claimed.authMethod,
    credentialHash,
    credentialPrefix,
    certificateRef: certRef,
    credentialExpiresAt,
    enrolledBy: claimed.authorizedBy,
    enrolledAt: now,
    lastSeenAt: now,
    metadataJson: JSON.stringify(safeMeta),
  });

  await recordDigitalCoreAudit({
    category: 'device',
    eventType: 'DEVICE_ENROLLED',
    severity: 'info',
    tenantId: claimed.tenantId,
    actor: claimed.authorizedBy,
    actorType: 'device',
    target: `device:${deviceId} (${claimed.deviceType})`,
    correlationId: input.correlationId ?? null,
    outcome: 'allow',
    detail: `Enrolled authorized device ${deviceId} (${claimed.displayName}, type=${claimed.deviceType}, auth=${claimed.authMethod}).`,
  });

  const rows = await db
    .select()
    .from(digitalCoreDevices)
    .where(eq(digitalCoreDevices.id, deviceId))
    .limit(1);

  return {
    device: mapDeviceRow(rows[0]),
    plainDeviceCredential,
  };
}

/**
 * Verifies a registered device's credential (constant-time SHA-256 comparison),
 * enforces active registration and non-expired credentials, and updates `lastSeenAt`.
 */
export async function verifyDeviceCredentialAndTouch(input: {
  deviceId: string;
  plainCredential: string;
  certificateRef?: string;
}): Promise<{
  verified: boolean;
  reason: string;
  device?: AuthorizedDeviceRecord;
}> {
  const rows = await db
    .select()
    .from(digitalCoreDevices)
    .where(eq(digitalCoreDevices.id, input.deviceId))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return { verified: false, reason: 'Unknown device identifier.' };
  }
  if (row.registrationStatus !== 'active' || row.revokedAt) {
    return {
      verified: false,
      reason: `Device registration status is "${row.registrationStatus}" (revoked or removed).`,
    };
  }
  if (row.credentialExpiresAt.getTime() <= Date.now()) {
    return { verified: false, reason: 'Device credential has expired; re-enrollment required.' };
  }

  const providedHash = sha256Hex(String(input.plainCredential || ''));
  if (!timingSafeHexEquals(providedHash, row.credentialHash)) {
    await recordDigitalCoreAudit({
      category: 'auth',
      eventType: 'DEVICE_AUTH_FAILED',
      severity: 'warning',
      tenantId: row.tenantId,
      actor: input.deviceId,
      actorType: 'device',
      target: `device:${input.deviceId}`,
      outcome: 'deny',
      detail: 'Device credential verification failed (hash mismatch).',
    });
    return { verified: false, reason: 'Invalid device credential.' };
  }

  if (
    row.authMethod === 'mtls_cert_sha256' &&
    (!row.certificateRef || input.certificateRef !== row.certificateRef)
  ) {
    return { verified: false, reason: 'Device certificate fingerprint mismatch.' };
  }

  const now = new Date();
  await db
    .update(digitalCoreDevices)
    .set({
      connectionStatus: 'online',
      lastSeenAt: now,
    })
    .where(eq(digitalCoreDevices.id, row.id));

  const updated = await db
    .select()
    .from(digitalCoreDevices)
    .where(eq(digitalCoreDevices.id, row.id))
    .limit(1);

  return {
    verified: true,
    reason: 'Device credential verified.',
    device: mapDeviceRow(updated[0]),
  };
}

export async function listDevicesForTenant(tenantId: string): Promise<AuthorizedDeviceRecord[]> {
  const rows = await db
    .select()
    .from(digitalCoreDevices)
    .where(eq(digitalCoreDevices.tenantId, tenantId))
    .orderBy(desc(digitalCoreDevices.enrolledAt))
    .limit(100);
  return rows.map(mapDeviceRow);
}

export async function getDeviceForTenant(
  tenantId: string,
  deviceId: string
): Promise<AuthorizedDeviceRecord | null> {
  const rows = await db
    .select()
    .from(digitalCoreDevices)
    .where(
      and(
        eq(digitalCoreDevices.id, deviceId),
        eq(digitalCoreDevices.tenantId, tenantId)
      )
    )
    .limit(1);
  return rows[0] ? mapDeviceRow(rows[0]) : null;
}

export async function updateDeviceConnectionStatus(input: {
  deviceId: string;
  tenantId: string;
  connectionStatus: 'registered' | 'online' | 'offline' | 'suspended';
  actor: string;
  correlationId?: string;
}): Promise<AuthorizedDeviceRecord> {
  const rows = await db
    .select()
    .from(digitalCoreDevices)
    .where(
      and(
        eq(digitalCoreDevices.id, input.deviceId),
        eq(digitalCoreDevices.tenantId, input.tenantId)
      )
    )
    .limit(1);
  const existing = rows[0];
  if (!existing) {
    throw new Error('Device not found in tenant registry.');
  }
  if (existing.registrationStatus !== 'active') {
    throw new Error(`Cannot change connection status for ${existing.registrationStatus} device.`);
  }

  await db
    .update(digitalCoreDevices)
    .set({
      connectionStatus: input.connectionStatus,
      lastSeenAt: input.connectionStatus === 'online' ? new Date() : existing.lastSeenAt,
    })
    .where(eq(digitalCoreDevices.id, existing.id));

  await recordDigitalCoreAudit({
    category: 'device',
    eventType: 'DEVICE_STATUS_UPDATED',
    severity: 'info',
    tenantId: existing.tenantId,
    actor: input.actor,
    actorType: 'user',
    target: `device:${existing.id}`,
    correlationId: input.correlationId ?? null,
    outcome: 'allow',
    detail: `Updated device ${existing.id} connectionStatus to "${input.connectionStatus}".`,
  });

  const updated = await db
    .select()
    .from(digitalCoreDevices)
    .where(eq(digitalCoreDevices.id, existing.id))
    .limit(1);
  return mapDeviceRow(updated[0]);
}

export async function revokeDevice(input: {
  deviceId: string;
  callerUid: string;
  callerActor: string;
  callerIsAdmin: boolean;
  reason?: string;
  correlationId?: string;
}): Promise<AuthorizedDeviceRecord> {
  const rows = await db
    .select()
    .from(digitalCoreDevices)
    .where(eq(digitalCoreDevices.id, input.deviceId))
    .limit(1);
  const existing = rows[0];
  if (!existing) {
    throw new Error('Device not found.');
  }
  if (existing.tenantId !== input.callerUid && !input.callerIsAdmin) {
    throw new Error('Forbidden: device belongs to another tenant.');
  }

  const now = new Date();
  const reason = (input.reason || 'Revoked by authorized operator').trim().slice(0, 240);

  await db
    .update(digitalCoreDevices)
    .set({
      registrationStatus: 'revoked',
      connectionStatus: 'revoked',
      revokedAt: now,
      revokedBy: input.callerActor,
      revocationReason: reason,
    })
    .where(eq(digitalCoreDevices.id, existing.id));

  const revokedGrants = await revokeAllPermissionsForPrincipal({
    tenantId: existing.tenantId,
    principalType: 'device',
    principalId: existing.id,
    actor: input.callerActor,
    reason: `Cascade revoke on device revocation: ${reason}`,
  });

  await recordDigitalCoreAudit({
    category: 'device',
    eventType: 'DEVICE_REVOKED',
    severity: 'warning',
    tenantId: existing.tenantId,
    actor: input.callerActor,
    actorType: input.callerIsAdmin ? 'admin' : 'user',
    target: `device:${existing.id} (${existing.deviceType})`,
    correlationId: input.correlationId ?? null,
    outcome: 'allow',
    detail: `Revoked device ${existing.id} and cascaded revocation to ${revokedGrants} permission grant(s). Reason: ${reason}`,
  });

  const updated = await db
    .select()
    .from(digitalCoreDevices)
    .where(eq(digitalCoreDevices.id, existing.id))
    .limit(1);
  return mapDeviceRow(updated[0]);
}

export async function removeDevice(input: {
  deviceId: string;
  callerUid: string;
  callerActor: string;
  callerIsAdmin: boolean;
  reason?: string;
  correlationId?: string;
}): Promise<{ removed: boolean; deviceId: string }> {
  const rows = await db
    .select()
    .from(digitalCoreDevices)
    .where(eq(digitalCoreDevices.id, input.deviceId))
    .limit(1);
  const existing = rows[0];
  if (!existing) {
    throw new Error('Device not found.');
  }
  if (existing.tenantId !== input.callerUid && !input.callerIsAdmin) {
    throw new Error('Forbidden: device belongs to another tenant.');
  }

  const reason = (input.reason || 'Removed by authorized operator').trim().slice(0, 240);

  await revokeAllPermissionsForPrincipal({
    tenantId: existing.tenantId,
    principalType: 'device',
    principalId: existing.id,
    actor: input.callerActor,
    reason: `Cascade revoke on device removal: ${reason}`,
  });

  await db.delete(digitalCoreDevices).where(eq(digitalCoreDevices.id, existing.id));

  await recordDigitalCoreAudit({
    category: 'device',
    eventType: 'DEVICE_REMOVED',
    severity: 'warning',
    tenantId: existing.tenantId,
    actor: input.callerActor,
    actorType: input.callerIsAdmin ? 'admin' : 'user',
    target: `device:${existing.id} (${existing.deviceType})`,
    correlationId: input.correlationId ?? null,
    outcome: 'allow',
    detail: `Removed device ${existing.id} (${existing.displayName}) from authorized registry. Reason: ${reason}`,
  });

  return { removed: true, deviceId: existing.id };
}
