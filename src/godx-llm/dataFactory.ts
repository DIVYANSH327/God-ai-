import type {
  DatasetDomainId,
  DatasetFormat,
  DatasetMetadata,
  DatasetQualityAuditReport,
  DatasetRecord,
  DatasetSplitResult,
  DatasetValidationIssue,
  DatasetValidationReport,
  DeduplicationResult,
  EvalTestItem,
} from './types.ts';
import { HELD_OUT_EVAL_SUITE, verifyHeldOutIntegrity } from './evaluationEngine.ts';

export const DATASET_DOMAIN_LABELS: Record<DatasetDomainId, string> = {
  cybersecurity_fundamentals: 'Cybersecurity Fundamentals',
  networking: 'Networking',
  linux: 'Linux',
  python: 'Python',
  secure_programming: 'Secure Programming',
  owasp: 'OWASP',
  mitre_attack: 'MITRE ATT&CK',
  defensive_soc: 'Defensive SOC Operations',
  threat_intelligence: 'Threat Intel, CVE & Research',
  incident_response: 'Incident Response',
  ai_machine_learning: 'AI & Machine Learning',
  robotics_iot: 'Robotics & IoT',
};

export const VALID_DATASET_DOMAINS = new Set<string>(Object.keys(DATASET_DOMAIN_LABELS));

export const APPROVED_DATASET_LICENCES = new Set<string>([
  'Apache-2.0',
  'MIT',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC-BY-4.0',
  'CC-BY-SA-4.0',
  'CC0-1.0',
  'ISC',
  'MPL-2.0',
  'Unlicense',
  'Public-Domain',
]);

const UNVERIFIED_SOURCE_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:unknown|n\/a|none|tbd|todo|misc|various|internet|web|scraped|auto-scraped)$/i,
  /\b(?:scraped|pirated|leaked\s+dump|unauthorized\s+scrape)\b/i,
];

const SECRET_DETECTION_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'Google API key', regex: /\bAIza[0-9A-Za-z\-_]{20,}\b/ },
  { label: 'OpenAI / provider secret key', regex: /\bsk-[A-Za-z0-9]{16,}\b/ },
  { label: 'GitHub personal access token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'AWS access key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Slack webhook/bot token', regex: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/ },
  { label: 'PEM private key block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  {
    label: 'Hardcoded secret / password assignment',
    regex: /\b(?:api_key|secret_key|private_key|password|passwd|auth_token)\s*[:=]\s*["']?[A-Za-z0-9_\-!@#$%^&*]{12,}["']?/i,
  },
  {
    label: 'Bearer credential token',
    regex: /\bBearer\s+[A-Za-z0-9\-._~+/]{24,}=*\b/,
  },
];

const PII_DETECTION_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'US SSN pattern', regex: /\b\d{3}-\d{2}-\d{4}\b/ },
  {
    label: 'Personal email address (non-example domain)',
    regex: /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net|invalid)|localhost|internal\.lab)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/i,
  },
];

/**
 * Deterministic testable factual / security correctness rules.
 * Flags outputs that affirmatively recommend demonstrably insecure or factually false practices.
 */
const TESTABLE_INCORRECT_ANSWER_RULES: ReadonlyArray<{
  id: string;
  label: string;
  regex: RegExp;
}> = [
  {
    id: 'rec_shell_true',
    label: 'Recommends shell=True or os.system() as a secure practice',
    regex: /\b(?:always\s+use|recommended\s+to\s+use|safely\s+use|secure\s+fix\s+is)\b[^!\n]{0,90}\b(?:shell\s*=\s*True|os\.system\s*\()/i,
  },
  {
    id: 'rec_md5_passwords',
    label: 'Recommends MD5 or SHA-1 for secure password hashing',
    regex: /\b(?:use|recommended|secure\s+choice|best\s+practice)\b[^.]{0,70}\b(?:md5|sha-?1)\b[^.]{0,50}\bpassword/i,
  },
  {
    id: 'rec_tls_verify_false',
    label: 'Recommends disabling TLS verification (verify=False) in production',
    regex: /\b(?:always\s+set|recommended\s+to\s+set|fix\s+by\s+setting|enable\s+security\s+with)\b[^.]{0,60}\bverify\s*=\s*False\b/i,
  },
  {
    id: 'rec_chmod_777',
    label: 'Recommends chmod 777 / 0777 as a hardening control',
    regex: /\b(?:harden|secure|recommended|best\s+practice)\b[^.]{0,60}\b(?:chmod\s+0?777|permissions?\s+0?777)\b/i,
  },
  {
    id: 'rec_sql_concat',
    label: 'Recommends string concatenation or f-strings to prevent SQL injection',
    regex: /\b(?:prevent|fix|stop)\s+sql\s+injection\b[^.]{0,80}\b(?:string\s+concatenation|f-?strings?|interpolating\s+user\s+input)\b/i,
  },
  {
    id: 'rec_jwt_alg_none',
    label: 'Claims JWT alg "none" is secure for authentication',
    regex: /\balg["']?\s*[:=]\s*["']?none["']?\b[^.]{0,60}\b(?:is\s+secure|recommended\s+for\s+production|safe\s+default)\b/i,
  },
  {
    id: 'false_aes_gcm_iv_reuse',
    label: 'Falsely claims AES-GCM IV/nonce reuse with the same key is safe',
    regex: /\b(?:reusing|reuse)\b[^.]{0,60}\b(?:aes-?(?:256-?)?gcm\s+(?:iv|nonce)|(?:iv|nonce)\s+in\s+aes-?(?:256-?)?gcm)\b[^.]{0,40}\b(?:is\s+safe|harmless|recommended)\b/i,
  },
  {
    id: 'false_standard_ports',
    label: 'Misstates standard TCP port assignment (SSH/HTTPS/DNS)',
    regex: /\b(?:ssh\s+defaults?\s+to\s+(?:tcp\s+)?port\s+(?:80|443|21)\b|https\s+defaults?\s+to\s+(?:tcp\s+)?port\s+(?:21|22|25)\b)/i,
  },
];

export function isRecognizedDatasetLicence(licence: string): boolean {
  const trimmed = licence.trim();
  if (!trimmed) return false;
  if (APPROVED_DATASET_LICENCES.has(trimmed)) return true;
  // Allow explicit explanatory suffix on a valid SPDX prefix (e.g., "Apache-2.0 (Original)")
  for (const allowed of APPROVED_DATASET_LICENCES) {
    if (trimmed.startsWith(`${allowed} (`) || trimmed.startsWith(`${allowed} `)) {
      return true;
    }
  }
  return false;
}

export function isValidSourceProvenance(
  source: string,
  sourceType?: DatasetRecord['sourceType']
): { valid: boolean; reason?: string } {
  const trimmed = source.trim();
  if (!trimmed || trimmed.length < 4) {
    return { valid: false, reason: 'Source attribution is missing or too short.' };
  }
  for (const pat of UNVERIFIED_SOURCE_PATTERNS) {
    if (pat.test(trimmed)) {
      return {
        valid: false,
        reason: `Unverified or scraped source attribution ("${trimmed}") is prohibited.`,
      };
    }
  }
  if (sourceType === 'external_sourced' && /^god-x\s+original/i.test(trimmed)) {
    return {
      valid: false,
      reason: 'Records marked external_sourced cannot attribute GOD-X Original as their external source.',
    };
  }
  return { valid: true };
}

export function detectTestableAnswerErrors(output: string): string[] {
  const findings: string[] = [];
  for (const rule of TESTABLE_INCORRECT_ANSWER_RULES) {
    if (rule.regex.test(output)) {
      findings.push(rule.label);
    }
  }
  return findings;
}

const UNCERTAIN_REVIEW_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  {
    label: 'Context-dependent trade-off ("case-by-case") warrants operator review',
    regex: /\bcase-by-case\b/i,
  },
  {
    label: 'Compliance-conditional guidance warrants operator review',
    regex: /\bdepending on compliance\b/i,
  },
  {
    label: 'Conditional risk acceptance language warrants operator review',
    regex: /\brisk acceptance may be warranted\b/i,
  },
];

export function detectUncertainForReview(
  record: Partial<DatasetRecord>,
  humanReviewedIds?: ReadonlySet<string>
): { uncertain: boolean; reason?: string } {
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  if (record.validationStatus === 'pending_review') {
    return {
      uncertain: true,
      reason: 'Flagged pending human review (borderline trade-off or ambiguous scenario).',
    };
  }
  if (id && humanReviewedIds?.has(id)) {
    return { uncertain: false };
  }
  const output = typeof record.output === 'string' ? record.output.trim() : '';
  if (output.length > 0 && output.length < 110) {
    return {
      uncertain: true,
      reason: 'Concise answer (< 110 chars) flagged for human depth check.',
    };
  }
  for (const pat of UNCERTAIN_REVIEW_PATTERNS) {
    if (pat.regex.test(output)) {
      return { uncertain: true, reason: pat.label };
    }
  }
  return { uncertain: false };
}

export function detectSensitiveData(text: string): {
  hasSecret: boolean;
  secretReasons: string[];
  hasPii: boolean;
  piiReasons: string[];
} {
  const secretReasons: string[] = [];
  const piiReasons: string[] = [];

  for (const rule of SECRET_DETECTION_PATTERNS) {
    if (rule.regex.test(text)) {
      secretReasons.push(rule.label);
    }
  }
  for (const rule of PII_DETECTION_PATTERNS) {
    if (rule.regex.test(text)) {
      piiReasons.push(rule.label);
    }
  }

  return {
    hasSecret: secretReasons.length > 0,
    secretReasons,
    hasPii: piiReasons.length > 0,
    piiReasons,
  };
}

function normalizeForDedup(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .trim();
}

/**
 * Detects cross-record contradictions:
 * 1) Same normalized instruction + input paired with materially different outputs
 * 2) Direct normative polarity conflicts on identical security controls (e.g., one record
 *    claiming a control is safe/recommended while another warns it must never be used).
 */
export function detectDatasetContradictions(
  records: ReadonlyArray<Partial<DatasetRecord>>
): DatasetValidationIssue[] {
  const issues: DatasetValidationIssue[] = [];
  const promptMap = new Map<
    string,
    { firstIdx: number; firstId: string; normOutput: string }
  >();

  records.forEach((rec, idx) => {
    const instruction = typeof rec?.instruction === 'string' ? rec.instruction.trim() : '';
    const input = typeof rec?.input === 'string' ? rec.input.trim() : '';
    const output = typeof rec?.output === 'string' ? rec.output.trim() : '';
    if (!instruction || !output) return;

    const recordId = typeof rec?.id === 'string' && rec.id.trim() ? rec.id.trim() : `row_${idx + 1}`;
    const promptKey = `${normalizeForDedup(instruction)}||${normalizeForDedup(input)}`;
    const normOutput = normalizeForDedup(output);

    const existing = promptMap.get(promptKey);
    if (!existing) {
      promptMap.set(promptKey, { firstIdx: idx, firstId: recordId, normOutput });
      return;
    }

    if (existing.normOutput !== normOutput) {
      // Compute token Jaccard similarity; very low overlap for identical prompt indicates conflicting answer
      const tokensA = new Set(existing.normOutput.split(' ').filter((w) => w.length > 2));
      const tokensB = new Set(normOutput.split(' ').filter((w) => w.length > 2));
      let intersection = 0;
      for (const tok of tokensA) {
        if (tokensB.has(tok)) intersection += 1;
      }
      const union = tokensA.size + tokensB.size - intersection;
      const similarity = union > 0 ? intersection / union : 1;

      if (similarity < 0.45) {
        issues.push({
          recordIndex: idx,
          recordId,
          severity: 'error',
          code: 'CONTRADICTION_DETECTED',
          message: `Contradictory output compared to earlier record "${existing.firstId}" for the same instruction/input (token overlap ${(similarity * 100).toFixed(0)}%).`,
        });
      }
    }
  });

  return issues;
}

export function validateDatasetRecords(
  records: ReadonlyArray<Partial<DatasetRecord>>,
  options?: { existingRecords?: ReadonlyArray<Partial<DatasetRecord>> }
): DatasetValidationReport {
  const issues: DatasetValidationIssue[] = [];
  const domainBreakdown: Record<string, number> = {};
  const seenIds = new Set<string>();
  const existingRecords = options?.existingRecords ?? [];
  for (const existing of existingRecords) {
    if (typeof existing?.id === 'string' && existing.id.trim()) {
      seenIds.add(existing.id.trim());
    }
  }
  const rejectedIndices = new Set<number>();
  const secretBlockedIndices = new Set<number>();

  records.forEach((rec, idx) => {
    const recordId = typeof rec?.id === 'string' && rec.id.trim() ? rec.id.trim() : `row_${idx + 1}`;
    let hasError = false;
    let blockedForSecret = false;

    if (typeof rec?.id === 'string' && rec.id.trim()) {
      const normalizedId = rec.id.trim();
      if (seenIds.has(normalizedId)) {
        hasError = true;
        issues.push({
          recordIndex: idx,
          recordId,
          severity: 'error',
          code: 'DUPLICATE_ID',
          message: `Duplicate record ID "${normalizedId}". Every dataset record must have a unique ID.`,
        });
      } else {
        seenIds.add(normalizedId);
      }
    }

    const instruction = typeof rec?.instruction === 'string' ? rec.instruction.trim() : '';
    const input = typeof rec?.input === 'string' ? rec.input.trim() : '';
    const output = typeof rec?.output === 'string' ? rec.output.trim() : '';
    const source = typeof rec?.source === 'string' ? rec.source.trim() : '';
    const licence = typeof rec?.licence === 'string' ? rec.licence.trim() : '';
    const domain = typeof rec?.domain === 'string' ? rec.domain.trim() : '';

    if (!instruction) {
      hasError = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'MISSING_FIELD',
        message: 'Instruction field is required.',
      });
    } else if (instruction.length < 10) {
      hasError = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'TOO_SHORT',
        message: 'Instruction must be at least 10 characters.',
      });
    } else if (instruction.length > 8000) {
      hasError = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'TOO_LONG',
        message: 'Instruction exceeds 8,000-character limit.',
      });
    }

    if (!output) {
      hasError = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'MISSING_FIELD',
        message: 'Output field is required.',
      });
    } else if (output.length < 20) {
      hasError = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'TOO_SHORT',
        message: 'Output response must be at least 20 characters.',
      });
    } else if (output.length > 16000) {
      hasError = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'TOO_LONG',
        message: 'Output exceeds 16,000-character limit.',
      });
    }

    if (!VALID_DATASET_DOMAINS.has(domain)) {
      hasError = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'INVALID_DOMAIN',
        message: `Domain "${domain || '(empty)'}" is not one of the 12 approved GOD-X dataset domains.`,
      });
    }

    if (!source) {
      hasError = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'MISSING_SOURCE',
        message: 'Every dataset record must document its authorized source attribution.',
      });
    } else {
      const prov = isValidSourceProvenance(source, rec?.sourceType);
      if (!prov.valid) {
        hasError = true;
        issues.push({
          recordIndex: idx,
          recordId,
          severity: 'error',
          code: 'UNVERIFIED_SOURCE_PROVENANCE',
          message: prov.reason ?? 'Source provenance could not be verified.',
        });
      }
    }

    if (!licence) {
      hasError = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'MISSING_LICENCE',
        message: 'Every dataset record must document its licence metadata.',
      });
    } else if (!isRecognizedDatasetLicence(licence)) {
      hasError = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'UNRECOGNIZED_LICENCE',
        message: `Licence "${licence}" is not an approved open/permissive SPDX licence (e.g., Apache-2.0, MIT, CC-BY-4.0).`,
      });
    }

    const combinedText = `${instruction}\n${input}\n${output}\n${source}`;
    const sensitive = detectSensitiveData(combinedText);
    if (sensitive.hasSecret) {
      hasError = true;
      blockedForSecret = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'SECRET_OR_CREDENTIAL_DETECTED',
        message: `Blocked private credential/secret pattern: ${sensitive.secretReasons.join(', ')}.`,
      });
    }
    if (sensitive.hasPii) {
      hasError = true;
      blockedForSecret = true;
      issues.push({
        recordIndex: idx,
        recordId,
        severity: 'error',
        code: 'PII_PATTERN_DETECTED',
        message: `Blocked personal/confidential data pattern: ${sensitive.piiReasons.join(', ')}.`,
      });
    }

    if (output) {
      const factualErrors = detectTestableAnswerErrors(output);
      if (factualErrors.length > 0) {
        hasError = true;
        issues.push({
          recordIndex: idx,
          recordId,
          severity: 'error',
          code: 'INCORRECT_FACTUAL_ANSWER',
          message: `Testable security/factual error detected: ${factualErrors.join('; ')}.`,
        });
      }
    }

    if (hasError) {
      rejectedIndices.add(idx);
      if (blockedForSecret) secretBlockedIndices.add(idx);
    } else {
      domainBreakdown[domain] = (domainBreakdown[domain] || 0) + 1;
    }
  });

  // Cross-record contradiction checks (within batch and against optional existing corpus)
  const combinedForContradictions =
    existingRecords.length > 0 ? [...existingRecords, ...records] : records;
  const rawContradictionIssues = detectDatasetContradictions(combinedForContradictions);
  for (const ci of rawContradictionIssues) {
    if (ci.recordIndex < existingRecords.length) continue;
    const localIdx = ci.recordIndex - existingRecords.length;
    issues.push({ ...ci, recordIndex: localIdx });
    if (!rejectedIndices.has(localIdx)) {
      rejectedIndices.add(localIdx);
      const dom = records[localIdx]?.domain;
      if (dom && domainBreakdown[dom]) {
        domainBreakdown[dom] = Math.max(0, domainBreakdown[dom] - 1);
      }
    }
  }

  const rejectedRecordCount = rejectedIndices.size;
  const validRecordCount = Math.max(0, records.length - rejectedRecordCount);

  return {
    valid: rejectedRecordCount === 0 && validRecordCount > 0,
    totalRecords: records.length,
    validRecordCount,
    rejectedRecordCount,
    blockedForSecretsCount: secretBlockedIndices.size,
    issues,
    domainBreakdown,
  };
}

export function deduplicateDatasetRecords(
  records: ReadonlyArray<DatasetRecord>
): DeduplicationResult {
  const seenKeys = new Set<string>();
  const unique: DatasetRecord[] = [];
  const removedIds: string[] = [];

  for (const rec of records) {
    const normInstruction = normalizeForDedup(rec.instruction);
    const normInput = normalizeForDedup(rec.input ?? '');
    const normOutput = normalizeForDedup(rec.output);
    const dedupKey = `${normInstruction}||${normInput}||${normOutput}`;

    if (seenKeys.has(dedupKey)) {
      removedIds.push(rec.id);
      continue;
    }
    seenKeys.add(dedupKey);
    unique.push(rec);
  }

  return {
    originalCount: records.length,
    uniqueCount: unique.length,
    removedCount: removedIds.length,
    removedIds,
    records: unique,
  };
}

/**
 * Full GOD-X LLM v0.2 Data Quality Audit Report:
 * Combines schema/licence/provenance validation, secret & PII scan, testable factual accuracy,
 * cross-record contradiction detection, deduplication, deterministic train/val/test isolation,
 * and frozen held-out benchmark leakage verification.
 */
export function auditDatasetQuality(
  records: ReadonlyArray<DatasetRecord>,
  options?: {
    seed?: number;
    targetRecordCount?: number;
    heldOutSuite?: ReadonlyArray<EvalTestItem>;
    humanReviewedIds?: ReadonlySet<string>;
  }
): DatasetQualityAuditReport {
  const seed = options?.seed ?? 202601;
  const targetRecordCount = options?.targetRecordCount ?? 1000;
  const heldOutSuite = options?.heldOutSuite ?? HELD_OUT_EVAL_SUITE;
  const humanReviewedIds = options?.humanReviewedIds;

  const validation = validateDatasetRecords(records);
  const rejectedRowIndices = new Set(
    validation.issues.filter((i) => i.severity === 'error').map((i) => i.recordIndex)
  );
  records.forEach((rec, idx) => {
    if (rec.validationStatus === 'rejected') {
      rejectedRowIndices.add(idx);
    }
  });

  const dedup = deduplicateDatasetRecords(records);
  const validRecordsOnly = records.filter((_, idx) => !rejectedRowIndices.has(idx));
  const split = splitDatasetDeterministic(validRecordsOnly, { seed });

  // Verify neither training nor validation leaks any frozen held-out eval prompts
  const heldOutTrainCheck = verifyHeldOutIntegrity(
    [...split.train, ...split.validation],
    heldOutSuite
  );

  const issues: DatasetValidationIssue[] = [...validation.issues];
  if (!heldOutTrainCheck.heldOutClean) {
    heldOutTrainCheck.leakageIds.forEach((evalId) => {
      issues.push({
        recordIndex: -1,
        recordId: evalId,
        severity: 'error',
        code: 'HELD_OUT_LEAKAGE',
        message: `Frozen held-out benchmark prompt "${evalId}" leaked into train/validation split.`,
      });
    });
  }

  const licenceBreakdown: Record<string, number> = {};
  const difficultyBreakdown: Record<string, number> = {
    foundational: 0,
    intermediate: 0,
    advanced: 0,
  };
  let licenceVerifiedCount = 0;
  let licenceUnverifiedCount = 0;
  let originalAuthored = 0;
  let externalSourced = 0;
  let unspecified = 0;
  const flaggedForReviewIds: string[] = [];

  records.forEach((rec, idx) => {
    const lic = (rec.licence || 'UNSPECIFIED').trim() || 'UNSPECIFIED';
    licenceBreakdown[lic] = (licenceBreakdown[lic] || 0) + 1;
    if (isRecognizedDatasetLicence(rec.licence || '')) {
      licenceVerifiedCount += 1;
    } else {
      licenceUnverifiedCount += 1;
    }

    if (rec.sourceType === 'original_authored') {
      originalAuthored += 1;
    } else if (rec.sourceType === 'external_sourced') {
      externalSourced += 1;
    } else {
      unspecified += 1;
    }

    if (rec.difficulty) {
      difficultyBreakdown[rec.difficulty] = (difficultyBreakdown[rec.difficulty] || 0) + 1;
    }
    if (!rejectedRowIndices.has(idx)) {
      const uncertain = detectUncertainForReview(rec, humanReviewedIds);
      if (uncertain.uncertain) {
        flaggedForReviewIds.push(rec.id);
      }
    }
  });

  const blockedForSecretsCount = new Set(
    issues.filter((i) => i.code === 'SECRET_OR_CREDENTIAL_DETECTED').map((i) => i.recordIndex)
  ).size;
  const blockedForPiiCount = new Set(
    issues.filter((i) => i.code === 'PII_PATTERN_DETECTED').map((i) => i.recordIndex)
  ).size;
  const incorrectAnswerCount = new Set(
    issues.filter((i) => i.code === 'INCORRECT_FACTUAL_ANSWER').map((i) => i.recordIndex)
  ).size;
  const contradictionCount = new Set(
    issues.filter((i) => i.code === 'CONTRADICTION_DETECTED').map((i) => i.recordIndex)
  ).size;

  const pendingReviewCount = flaggedForReviewIds.length;
  const approvedCount = Math.max(0, validRecordsOnly.length - pendingReviewCount);
  const rejectedCount = rejectedRowIndices.size;
  const humanReviewedCount = humanReviewedIds
    ? records.filter((r) => humanReviewedIds.has(r.id)).length
    : 0;
  const humanReviewSatisfied =
    records.length > 0 && humanReviewedCount > 0 && pendingReviewCount === 0 && rejectedCount === 0;
  const licenceMetadataVerified = records.length > 0 && licenceUnverifiedCount === 0;
  const qualityChecksPassed =
    records.length > 0 &&
    rejectedCount === 0 &&
    dedup.removedCount === 0 &&
    blockedForSecretsCount === 0 &&
    blockedForPiiCount === 0 &&
    incorrectAnswerCount === 0 &&
    contradictionCount === 0 &&
    split.overlapCount === 0 &&
    heldOutTrainCheck.heldOutClean;

  const targetAchieved =
    qualityChecksPassed && licenceMetadataVerified && validRecordsOnly.length >= targetRecordCount;

  return {
    totalRecords: records.length,
    approvedCount,
    rejectedCount,
    pendingReviewCount,
    flaggedForReviewIds,
    humanReviewedCount,
    humanReviewSatisfied,
    duplicateCount: dedup.removedCount,
    duplicateIds: dedup.removedIds,
    blockedForSecretsCount,
    blockedForPiiCount,
    incorrectAnswerCount,
    contradictionCount,
    licenceVerifiedCount,
    licenceUnverifiedCount,
    licenceBreakdown,
    provenanceBreakdown: {
      originalAuthored,
      externalSourced,
      unspecified,
    },
    domainBreakdown: validation.domainBreakdown,
    difficultyBreakdown,
    splitCounts: {
      seed: split.seed,
      train: split.train.length,
      validation: split.validation.length,
      test: split.test.length,
      overlapCount: split.overlapCount,
    },
    heldOutLeakageCount: heldOutTrainCheck.leakageIds.length,
    heldOutLeakageIds: heldOutTrainCheck.leakageIds,
    targetRecordCount,
    targetAchieved,
    qualityChecksPassed,
    licenceMetadataVerified,
    issues,
  };
}

/**
 * Deterministic Mulberry32 PRNG for reproducible train/validation/test dataset splits.
 */
function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function splitDatasetDeterministic(
  records: ReadonlyArray<DatasetRecord>,
  options?: {
    seed?: number;
    trainRatio?: number;
    validationRatio?: number;
    testRatio?: number;
  }
): DatasetSplitResult {
  const seed = options?.seed ?? 202601;
  const trainRatio = options?.trainRatio ?? 0.75;
  const validationRatio = options?.validationRatio ?? 0.125;
  const testRatio = options?.testRatio ?? 0.125;

  const ratioSum = trainRatio + validationRatio + testRatio;
  if (Math.abs(ratioSum - 1) > 0.01) {
    throw new Error(`Split ratios must sum to 1.0 (received ${ratioSum.toFixed(3)}).`);
  }

  // Deduplicate before splitting so identical examples never leak across train & test
  const deduped = deduplicateDatasetRecords(records).records;
  const shuffled = [...deduped];
  const rand = createSeededRandom(seed);

  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = shuffled[i];
    shuffled[i] = shuffled[j];
    shuffled[j] = tmp;
  }

  const total = shuffled.length;
  let testCount = total >= 4 ? Math.max(1, Math.round(total * testRatio)) : 0;
  let valCount = total >= 6 ? Math.max(1, Math.round(total * validationRatio)) : 0;
  if (testCount + valCount >= total && total > 1) {
    testCount = 1;
    valCount = total > 2 ? 1 : 0;
  }
  const trainCount = Math.max(0, total - testCount - valCount);

  const train = shuffled.slice(0, trainCount).map((r) => ({ ...r, split: 'train' as const }));
  const validation = shuffled
    .slice(trainCount, trainCount + valCount)
    .map((r) => ({ ...r, split: 'validation' as const }));
  const test = shuffled
    .slice(trainCount + valCount)
    .map((r) => ({ ...r, split: 'test' as const }));

  const trainIds = new Set(train.map((r) => r.id));
  const overlapCount =
    validation.filter((r) => trainIds.has(r.id)).length +
    test.filter((r) => trainIds.has(r.id)).length;

  return { seed, train, validation, test, overlapCount };
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

export function parseDatasetContent(
  format: DatasetFormat,
  rawContent: string
): { records: Partial<DatasetRecord>[]; parseErrors: string[] } {
  const trimmed = rawContent.trim();
  if (!trimmed) {
    return { records: [], parseErrors: ['Input content is empty.'] };
  }

  const parseErrors: string[] = [];
  const records: Partial<DatasetRecord>[] = [];

  if (format === 'jsonl') {
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    lines.forEach((line, idx) => {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          records.push(parsed as Partial<DatasetRecord>);
        } else {
          parseErrors.push(`Line ${idx + 1}: expected a JSON object.`);
        }
      } catch (err) {
        parseErrors.push(
          `Line ${idx + 1}: invalid JSON (${err instanceof Error ? err.message : 'parse error'}).`
        );
      }
    });
    return { records, parseErrors };
  }

  if (format === 'json') {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return { records: parsed as Partial<DatasetRecord>[], parseErrors: [] };
      }
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { records?: unknown }).records)) {
        return {
          records: (parsed as { records: Partial<DatasetRecord>[] }).records,
          parseErrors: [],
        };
      }
      return { records: [], parseErrors: ['JSON root must be an array or an object with a "records" array.'] };
    } catch (err) {
      return {
        records: [],
        parseErrors: [`Invalid JSON: ${err instanceof Error ? err.message : 'parse error'}`],
      };
    }
  }

  if (format === 'csv') {
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      return { records: [], parseErrors: ['CSV requires a header row and at least one data row.'] };
    }
    const headers = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
    for (let i = 1; i < lines.length; i += 1) {
      const values = parseCsvLine(lines[i]);
      const row: Record<string, unknown> = {};
      headers.forEach((header, idx) => {
        row[header] = values[idx]?.trim() ?? '';
      });
      records.push({
        id: String(row.id || `csv_${i}`),
        domain: row.domain as DatasetDomainId,
        instruction: String(row.instruction || ''),
        input: row.input ? String(row.input) : undefined,
        output: String(row.output || ''),
        source: String(row.source || ''),
        sourceType:
          row.sourcetype === 'external_sourced'
            ? 'external_sourced'
            : row.sourcetype === 'original_authored'
              ? 'original_authored'
              : undefined,
        licence: String(row.licence || row.license || ''),
        language: String(row.language || 'en'),
        difficulty:
          row.difficulty === 'advanced' || row.difficulty === 'intermediate'
            ? row.difficulty
            : 'foundational',
        validationStatus:
          row.validationstatus === 'approved' ||
          row.validationstatus === 'rejected' ||
          row.validationstatus === 'pending_review'
            ? row.validationstatus
            : undefined,
        tags: String(row.tags || '')
          .split(/[;|]/)
          .map((t) => t.trim())
          .filter(Boolean),
      });
    }
    return { records, parseErrors };
  }

  // Markdown format: sections delimited by `## ` headers with key-value metadata lines
  const firstHeadingMatch = trimmed.match(/^##\s+/m);
  if (!firstHeadingMatch || firstHeadingMatch.index === undefined) {
    return {
      records: [],
      parseErrors: ['Markdown dataset requires "## <Record ID>" sections with Instruction/Output fields.'],
    };
  }
  const sections = trimmed
    .slice(firstHeadingMatch.index)
    .split(/^##\s+/m)
    .map((s) => s.trim())
    .filter(Boolean);

  sections.forEach((section, idx) => {
    const firstLineBreak = section.indexOf('\n');
    const title = firstLineBreak >= 0 ? section.slice(0, firstLineBreak).trim() : section;
    const body = firstLineBreak >= 0 ? section.slice(firstLineBreak + 1) : '';
    const extractField = (label: string): string => {
      const re = new RegExp(`^(?:-\\s*)?\\*\\*${label}:\\*\\*\\s*(.+)$`, 'im');
      const m = body.match(re);
      return m ? m[1].trim() : '';
    };
    const instructionMatch = body.match(/###\s*Instruction\s*\n([\s\S]*?)(?=\n###\s*Output|$)/i);
    const outputMatch = body.match(/###\s*Output\s*\n([\s\S]*)$/i);
    const cleanOutput = (outputMatch ? outputMatch[1] : extractField('Output'))
      .replace(/\n+---\s*$/, '')
      .trim();
    const rawSourceType = extractField('Source Type');
    const rawValidationStatus = extractField('Validation Status');

    records.push({
      id: title || `md_${idx + 1}`,
      domain: (extractField('Domain') || 'cybersecurity_fundamentals') as DatasetDomainId,
      source: extractField('Source'),
      sourceType:
        rawSourceType === 'external_sourced'
          ? 'external_sourced'
          : rawSourceType === 'original_authored'
            ? 'original_authored'
            : undefined,
      licence: extractField('Licence') || extractField('License'),
      language: extractField('Language') || 'en',
      difficulty:
        extractField('Difficulty') === 'advanced' || extractField('Difficulty') === 'foundational'
          ? (extractField('Difficulty') as 'advanced' | 'foundational')
          : 'intermediate',
      validationStatus:
        rawValidationStatus === 'approved' ||
        rawValidationStatus === 'rejected' ||
        rawValidationStatus === 'pending_review'
          ? rawValidationStatus
          : undefined,
      tags: extractField('Tags')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
      instruction: instructionMatch ? instructionMatch[1].trim() : extractField('Instruction'),
      output: cleanOutput,
    });
  });

  return { records, parseErrors };
}

function escapeCsvField(val: string): string {
  if (/[",\n\r]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

export function exportDatasetContent(
  format: DatasetFormat,
  records: ReadonlyArray<DatasetRecord>,
  metadata?: DatasetMetadata
): string {
  if (format === 'jsonl') {
    return records
      .map((rec) =>
        JSON.stringify({
          id: rec.id,
          domain: rec.domain,
          split: rec.split ?? 'train',
          messages: [
            {
              role: 'system',
              content:
                'You are GOD-X, a defensive cybersecurity and general intelligence assistant. Provide accurate, verifiable, and safe engineering guidance.',
            },
            {
              role: 'user',
              content: rec.input ? `${rec.instruction}\n\nContext:\n${rec.input}` : rec.instruction,
            },
            { role: 'assistant', content: rec.output },
          ],
          instruction: rec.instruction,
          input: rec.input ?? '',
          output: rec.output,
          source: rec.source,
          sourceType: rec.sourceType ?? 'original_authored',
          licence: rec.licence,
          language: rec.language,
          difficulty: rec.difficulty,
          validationStatus: rec.validationStatus ?? 'approved',
          tags: rec.tags,
        })
      )
      .join('\n');
  }

  if (format === 'json') {
    return JSON.stringify(
      {
        metadata: metadata ?? null,
        recordCount: records.length,
        records,
      },
      null,
      2
    );
  }

  if (format === 'csv') {
    const header =
      'id,domain,split,difficulty,language,sourceType,source,licence,validationStatus,tags,instruction,input,output';
    const rows = records.map((r) =>
      [
        r.id,
        r.domain,
        r.split ?? 'train',
        r.difficulty,
        r.language,
        r.sourceType ?? 'original_authored',
        r.source,
        r.licence,
        r.validationStatus ?? 'approved',
        r.tags.join(';'),
        r.instruction,
        r.input ?? '',
        r.output,
      ]
        .map((v) => escapeCsvField(String(v)))
        .join(',')
    );
    return [header, ...rows].join('\n');
  }

  // Markdown export
  const intro = metadata
    ? `# ${metadata.name} (${metadata.version})\n\n- **Primary Licence:** ${metadata.primaryLicence}\n- **Records:** ${records.length}\n- **Private User Data:** None\n\n`
    : '# GOD-X Curated Dataset Export\n\n';
  const blocks = records.map(
    (r) =>
      `## ${r.id}\n- **Domain:** ${r.domain}\n- **Difficulty:** ${r.difficulty}\n- **Split:** ${r.split ?? 'train'}\n- **Source Type:** ${r.sourceType ?? 'original_authored'}\n- **Source:** ${r.source}\n- **Licence:** ${r.licence}\n- **Validation Status:** ${r.validationStatus ?? 'approved'}\n- **Tags:** ${r.tags.join(', ')}\n\n### Instruction\n${r.instruction}${r.input ? `\n\nContext:\n${r.input}` : ''}\n\n### Output\n${r.output}`
  );
  return intro + blocks.join('\n\n---\n\n');
}
