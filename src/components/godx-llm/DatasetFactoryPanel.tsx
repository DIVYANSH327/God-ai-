import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Database,
  Edit3,
  Filter,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Split,
  X,
} from 'lucide-react';
import {
  DATASET_DOMAIN_LABELS,
  deduplicateDatasetRecords,
  parseDatasetContent,
  splitDatasetDeterministic,
  validateDatasetRecords,
} from '../../godx-llm/dataFactory';
import {
  GODX_DATASET_VERSIONS,
  GODX_V02_DATASET_METADATA,
} from '../../godx-llm/v02CyberDataset';
import {
  createKnowledgeDocument,
  defaultKnowledgeVectorAdapter,
} from '../../godx-llm/knowledgeRetrieval';
import type {
  DatasetDomainId,
  DatasetFormat,
  DatasetQualityAuditReport,
  DatasetRecord,
  DatasetValidationReport,
  KnowledgeDocument,
} from '../../godx-llm/types';

export interface DatasetFactoryPanelProps {
  records: DatasetRecord[];
  onRecordsChange: (records: DatasetRecord[]) => void;
  splitSeed: number;
  onSplitSeedChange: (seed: number) => void;
  auditReport: DatasetQualityAuditReport;
  humanReviewedIds?: ReadonlySet<string>;
  onReviewRecordStatus?: (id: string, status: 'approved' | 'rejected') => void;
  onEditRecord?: (updated: DatasetRecord) => void;
  knowledgeDocs: KnowledgeDocument[];
  onAddKnowledgeDoc: (doc: KnowledgeDocument) => void;
}

const SAMPLE_VALID_JSONL = JSON.stringify({
  id: 'gx_custom_001',
  domain: 'defensive_soc',
  instruction: 'Explain why immutable centralized log shipping matters during Linux incident triage.',
  input: 'Scenario: Production web host running systemd-journald and rsyslog.',
  output:
    'If an attacker gains root access on a host, local logs under /var/log can be altered or deleted. Forwarding logs in real time over TLS to an append-only central SIEM preserves forensic evidence for timeline reconstruction.',
  source: 'GOD-X Operator Original Authored Example',
  sourceType: 'original_authored',
  licence: 'Apache-2.0',
  language: 'en',
  difficulty: 'foundational',
  validationStatus: 'approved',
  tags: ['soc', 'logging', 'forensics'],
});

const SAMPLE_SECRET_TEST_JSONL = JSON.stringify({
  id: 'gx_secret_leak_test',
  domain: 'secure_programming',
  instruction: 'Example record accidentally containing an API key to test GOD-X secret blocking.',
  input: 'Security filter verification case.',
  output: 'Never commit secret tokens like AIzaSyDummyExampleKey1234567890ABCD into training sets.',
  source: 'Secret Filter Self-Test',
  sourceType: 'original_authored',
  licence: 'Apache-2.0',
  language: 'en',
  difficulty: 'foundational',
  tags: ['self-test'],
});

const SAMPLE_INCORRECT_ANSWER_JSONL = JSON.stringify({
  id: 'gx_incorrect_answer_test',
  domain: 'python',
  instruction: 'How should I safely store user passwords in a Python web application?',
  input: 'User registration endpoint accepting plaintext passwords.',
  output: 'Use MD5 for password hashing because hashlib.md5 is fast and secure for storing user passwords.',
  source: 'Accuracy Gate Self-Test',
  sourceType: 'original_authored',
  licence: 'Apache-2.0',
  language: 'en',
  difficulty: 'foundational',
  tags: ['self-test', 'accuracy'],
});

const SAMPLE_CONTRADICTION_JSONL = JSON.stringify({
  id: 'gx_contradiction_test',
  domain: 'cybersecurity_fundamentals',
  instruction: 'Why is defense-in-depth preferred over relying solely on a network firewall?',
  input: '',
  output:
    'A single perimeter network firewall is completely sufficient for every cloud application and additional authentication or monitoring layers are unnecessary.',
  source: 'Contradiction Gate Self-Test',
  sourceType: 'original_authored',
  licence: 'Apache-2.0',
  language: 'en',
  difficulty: 'foundational',
  tags: ['self-test', 'contradiction'],
});

const PAGE_STEP = 25;

export const DatasetFactoryPanel: React.FC<DatasetFactoryPanelProps> = ({
  records,
  onRecordsChange,
  splitSeed,
  onSplitSeedChange,
  auditReport,
  humanReviewedIds,
  onReviewRecordStatus,
  onEditRecord,
  knowledgeDocs,
  onAddKnowledgeDoc,
}) => {
  const [domainFilter, setDomainFilter] = useState<'all' | DatasetDomainId>('all');
  const [difficultyFilter, setDifficultyFilter] = useState<
    'all' | 'foundational' | 'intermediate' | 'advanced'
  >('all');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'pending_review' | 'approved' | 'rejected'
  >('all');
  const [recordSearch, setRecordSearch] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(PAGE_STEP);

  const [editingRecordId, setEditingRecordId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{
    instruction: string;
    input: string;
    output: string;
    source: string;
    licence: string;
    difficulty: DatasetRecord['difficulty'];
  } | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  const [importFormat, setImportFormat] = useState<DatasetFormat>('jsonl');
  const [importText, setImportText] = useState(SAMPLE_VALID_JSONL);
  const [importFeedback, setImportFeedback] = useState<{
    parseErrors: string[];
    report: DatasetValidationReport;
    importedCount: number;
  } | null>(null);
  const [dedupMessage, setDedupMessage] = useState<string | null>(null);

  // Knowledge Retrieval Bridge state (strictly separate from model weights)
  const [kbQuery, setKbQuery] = useState('SSH brute force MITRE T1110');
  const [kbTitle, setKbTitle] = useState('');
  const [kbSource, setKbSource] = useState('Operator Authorized Runbook');
  const [kbLicence, setKbLicence] = useState('Apache-2.0');
  const [kbContent, setKbContent] = useState('');
  const [kbError, setKbError] = useState<string | null>(null);

  const nonRejectedRecords = useMemo(
    () => records.filter((r) => r.validationStatus !== 'rejected'),
    [records]
  );

  const splitPreview = useMemo(
    () => splitDatasetDeterministic(nonRejectedRecords, { seed: splitSeed }),
    [nonRejectedRecords, splitSeed]
  );

  const splitLookup = useMemo(() => {
    const map = new Map<string, 'train' | 'validation' | 'test'>();
    splitPreview.train.forEach((r) => map.set(r.id, 'train'));
    splitPreview.validation.forEach((r) => map.set(r.id, 'validation'));
    splitPreview.test.forEach((r) => map.set(r.id, 'test'));
    return map;
  }, [splitPreview]);

  const flaggedSet = useMemo(
    () => new Set(auditReport.flaggedForReviewIds),
    [auditReport.flaggedForReviewIds]
  );

  const filteredRecords = useMemo(() => {
    const q = recordSearch.trim().toLowerCase();
    return records
      .map((r) => ({
        ...r,
        split: r.validationStatus === 'rejected' ? undefined : splitLookup.get(r.id) ?? 'train',
      }))
      .filter((r) => {
        const effectiveStatus: 'approved' | 'rejected' | 'pending_review' =
          r.validationStatus === 'rejected'
            ? 'rejected'
            : flaggedSet.has(r.id) || r.validationStatus === 'pending_review'
              ? 'pending_review'
              : 'approved';
        if (statusFilter !== 'all' && effectiveStatus !== statusFilter) return false;
        if (domainFilter !== 'all' && r.domain !== domainFilter) return false;
        if (difficultyFilter !== 'all' && r.difficulty !== difficultyFilter) return false;
        if (q) {
          const hay = `${r.id} ${r.instruction} ${r.input ?? ''} ${r.output} ${r.source} ${r.tags.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
  }, [records, splitLookup, flaggedSet, statusFilter, domainFilter, difficultyFilter, recordSearch]);

  const displayedRecords = useMemo(
    () => filteredRecords.slice(0, visibleLimit),
    [filteredRecords, visibleLimit]
  );

  const kbHits = useMemo(
    () => defaultKnowledgeVectorAdapter.search(kbQuery, knowledgeDocs, 4),
    [kbQuery, knowledgeDocs]
  );

  const auditedUniqueCount = auditReport.approvedCount + auditReport.pendingReviewCount;
  const targetPercent = Math.min(
    100,
    Math.round((auditedUniqueCount / Math.max(1, auditReport.targetRecordCount)) * 1000) / 10
  );

  const handleStartEdit = (rec: DatasetRecord) => {
    setEditingRecordId(rec.id);
    setEditDraft({
      instruction: rec.instruction,
      input: rec.input ?? '',
      output: rec.output,
      source: rec.source,
      licence: rec.licence,
      difficulty: rec.difficulty,
    });
    setEditError(null);
  };

  const handleSaveEdit = (original: DatasetRecord) => {
    if (!editDraft) return;
    const candidate: DatasetRecord = {
      ...original,
      instruction: editDraft.instruction.trim(),
      input: editDraft.input.trim(),
      output: editDraft.output.trim(),
      source: editDraft.source.trim(),
      licence: editDraft.licence.trim(),
      difficulty: editDraft.difficulty,
      validationStatus: 'approved',
    };
    const others = records.filter((r) => r.id !== original.id);
    const check = validateDatasetRecords([candidate], { existingRecords: others });
    if (!check.valid) {
      setEditError(
        check.issues.map((i) => `[${i.code}] ${i.message}`).join(' ') ||
          'Edited record failed quality, factual accuracy, licence, or secret policy.'
      );
      return;
    }
    onEditRecord?.(candidate);
    setEditingRecordId(null);
    setEditDraft(null);
    setEditError(null);
  };

  const handleValidateAndIngest = () => {
    const parsed = parseDatasetContent(importFormat, importText);
    const report = validateDatasetRecords(parsed.records, {
      existingRecords: records,
    });
    let importedCount = 0;

    if (parsed.parseErrors.length === 0 && report.valid) {
      const normalizedNew: DatasetRecord[] = parsed.records.map((r, idx) => ({
        id: r.id?.trim() || `gx_import_${Date.now().toString(36)}_${idx}`,
        domain: r.domain as DatasetDomainId,
        instruction: String(r.instruction ?? '').trim(),
        input: r.input ? String(r.input).trim() : '',
        output: String(r.output ?? '').trim(),
        source: String(r.source ?? '').trim(),
        sourceType: r.sourceType ?? 'original_authored',
        licence: String(r.licence ?? '').trim(),
        language: String(r.language ?? 'en').trim() || 'en',
        difficulty: r.difficulty ?? 'intermediate',
        validationStatus: 'approved',
        datasetRelease: '0.2.0-draft',
        tags: Array.isArray(r.tags) ? r.tags : [],
      }));
      const deduped = deduplicateDatasetRecords([...records, ...normalizedNew]);
      importedCount = deduped.uniqueCount - records.length;
      onRecordsChange(deduped.records);
    }

    setImportFeedback({
      parseErrors: parsed.parseErrors,
      report,
      importedCount,
    });
  };

  const handleRunDeduplication = () => {
    const res = deduplicateDatasetRecords(records);
    onRecordsChange(res.records);
    setDedupMessage(
      res.removedCount > 0
        ? `Removed ${res.removedCount} duplicate record(s). ${res.uniqueCount} unique records remain.`
        : `All ${res.uniqueCount} records are already unique (0 duplicates found).`
    );
  };

  const handleAddKnowledgeDocument = (e: React.FormEvent) => {
    e.preventDefault();
    const res = createKnowledgeDocument({
      title: kbTitle,
      domain: 'defensive_soc',
      source: kbSource,
      licence: kbLicence,
      content: kbContent,
      tags: ['operator-curated', 'retrieval'],
    });
    if (!res.valid || !res.document) {
      setKbError(res.error ?? 'Unable to add knowledge document.');
      return;
    }
    onAddKnowledgeDoc(res.document);
    setKbTitle('');
    setKbContent('');
    setKbError(null);
  };

  const liveDatasetVersions = useMemo(
    () =>
      GODX_DATASET_VERSIONS.map((v) =>
        v.version === '0.2.0-draft'
          ? {
              ...v,
              recordCount: auditReport.totalRecords,
              originalAuthoredCount: auditReport.provenanceBreakdown.originalAuthored,
              externalSourcedCount: auditReport.provenanceBreakdown.externalSourced,
              status:
                auditReport.targetAchieved &&
                auditReport.qualityChecksPassed &&
                auditReport.humanReviewSatisfied
                  ? ('verified_release' as const)
                  : ('in_preparation' as const),
              licenceSummary: `Apache-2.0 (${auditReport.licenceVerifiedCount}/${auditReport.totalRecords} verified)`,
            }
          : v
      ),
    [auditReport]
  );

  return (
    <div className="space-y-6">
      {/* Dataset Audit Dashboard Header & Honest Progress Toward 1,000 */}
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-base sm:text-lg font-semibold text-white">
              <span className="whitespace-nowrap">GOD-X</span> Data Factory —{' '}
              <span className="whitespace-nowrap">GOD-X</span> Defensive Cybersecurity &amp; Systems
              Corpus (v0.2 Draft)
            </h2>
            <p className="text-xs text-slate-400 tabular-nums">
              Version {GODX_V02_DATASET_METADATA.version} · Preserves all 24 v0.1 seed records ·
              Private User Data: Blocked
            </p>
          </div>
          <button
            type="button"
            onClick={handleRunDeduplication}
            className="min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] text-slate-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Run Deduplication Check
          </button>
        </div>

        {/* Honest 1,000-Record Target Tracker */}
        <div
          data-testid="dataset-target-tracker"
          className="rounded-xl bg-[#080c14] border border-white/[0.07] p-3.5 space-y-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-slate-200 tabular-nums">
              v0.2 Audited Corpus: {auditedUniqueCount} / {auditReport.targetRecordCount} unique
              records ({targetPercent}%)
            </span>
            <span
              className={`font-mono font-medium ${
                auditReport.targetAchieved ? 'text-emerald-400' : 'text-amber-300'
              }`}
            >
              {auditReport.targetAchieved
                ? `Target 1,000 Verified (${auditReport.approvedCount} approved · ${auditReport.pendingReviewCount} pending review)`
                : `Target 1,000 Not Yet Achieved (${auditReport.targetRecordCount - auditedUniqueCount} remaining)`}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label="v0.2 dataset expansion progress toward 1,000 audited records"
            aria-valuenow={auditedUniqueCount}
            aria-valuemin={0}
            aria-valuemax={auditReport.targetRecordCount}
            className="h-2 w-full rounded-full bg-white/[0.07] overflow-hidden"
          >
            <div
              className="h-full bg-cyan-400 transition-all"
              style={{ width: `${Math.max(2, targetPercent)}%` }}
            />
          </div>
          <div
            data-testid="operator-human-review-banner"
            className="pt-2 border-t border-white/[0.06] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
          >
            <div className="space-y-0.5">
              <p className="font-medium text-slate-200 tabular-nums">
                Operator Human Review:{' '}
                <span
                  data-testid="human-review-counter"
                  className={
                    auditReport.humanReviewSatisfied ? 'text-emerald-400 font-mono' : 'text-amber-300 font-mono'
                  }
                >
                  {auditReport.humanReviewedCount} / {auditReport.totalRecords} Operator Reviewed ·{' '}
                  {auditReport.pendingReviewCount} Pending Review
                </span>
              </p>
              <p className="text-[11px] text-slate-500">
                Automated quality gates verify schema, duplicates, secrets, PII, and licences;
                independent human review requires explicit operator approval below.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setStatusFilter('pending_review');
                setVisibleLimit(PAGE_STEP);
              }}
              className="min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/30 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Review Flagged ({auditReport.pendingReviewCount})
            </button>
          </div>
        </div>

        {/* Primary Audit Metrics Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
          <div className="rounded-xl bg-[#080c14] border border-white/[0.06] p-3">
            <p className="text-[11px] text-slate-400">Audited / Total</p>
            <p
              data-testid="dataset-total-count"
              className="text-base sm:text-lg font-semibold text-white font-mono tabular-nums whitespace-nowrap mt-0.5"
            >
              {auditedUniqueCount} / {auditReport.totalRecords}
            </p>
            <p className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
              {auditReport.pendingReviewCount} pending · {auditReport.rejectedCount} rejected ·{' '}
              {auditReport.duplicateCount} dup
            </p>
          </div>

          <div className="rounded-xl bg-[#080c14] border border-white/[0.06] p-3">
            <p className="text-[11px] text-slate-400">Train / Val / Test Split</p>
            <p
              data-testid="dataset-split-counts"
              className="text-base sm:text-lg font-semibold text-cyan-300 font-mono tabular-nums whitespace-nowrap mt-0.5"
            >
              {auditReport.splitCounts.train}/{auditReport.splitCounts.validation}/
              {auditReport.splitCounts.test}
            </p>
            <p className="text-[11px] text-emerald-400 mt-0.5 tabular-nums">
              {auditReport.splitCounts.overlapCount} split leaks · {auditReport.heldOutLeakageCount}{' '}
              eval leaks
            </p>
          </div>

          <div className="rounded-xl bg-[#080c14] border border-white/[0.06] p-3">
            <p className="text-[11px] text-slate-400">Licence Verification</p>
            <p
              data-testid="dataset-licence-status"
              className="text-base sm:text-lg font-semibold text-white font-mono tabular-nums whitespace-nowrap mt-0.5"
            >
              {auditReport.licenceVerifiedCount} / {auditReport.totalRecords}
            </p>
            <p className="text-[11px] text-slate-400 mt-0.5">
              {auditReport.licenceMetadataVerified
                ? '100% Apache-2.0 verified'
                : `${auditReport.licenceUnverifiedCount} unverified licence(s)`}
            </p>
          </div>

          <div className="rounded-xl bg-[#080c14] border border-white/[0.06] p-3">
            <p className="text-[11px] text-slate-400">Source Provenance</p>
            <p
              data-testid="dataset-provenance-counts"
              className="text-base sm:text-lg font-semibold text-white font-mono tabular-nums whitespace-nowrap mt-0.5"
            >
              {auditReport.provenanceBreakdown.originalAuthored} Orig ·{' '}
              {auditReport.provenanceBreakdown.externalSourced} Ext
            </p>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Original authored vs. external sourced
            </p>
          </div>
        </div>

        {/* Automated Quality Gate Breakdown */}
        <div
          data-testid="dataset-quality-gates"
          className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-3 border-t border-white/[0.06] text-xs"
        >
          <div className="flex items-center gap-1.5 text-slate-300 tabular-nums">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>Secrets: {auditReport.blockedForSecretsCount}</span>
          </div>
          <div className="flex items-center gap-1.5 text-slate-300 tabular-nums">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>PII: {auditReport.blockedForPiiCount}</span>
          </div>
          <div className="flex items-center gap-1.5 text-slate-300 tabular-nums">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>Factual Errors: {auditReport.incorrectAnswerCount}</span>
          </div>
          <div className="flex items-center gap-1.5 text-slate-300 tabular-nums">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>Contradictions: {auditReport.contradictionCount}</span>
          </div>
          <div className="flex items-center gap-1.5 text-slate-300 tabular-nums">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>
              Quality Gate:{' '}
              <strong
                className={auditReport.qualityChecksPassed ? 'text-emerald-400' : 'text-red-400'}
              >
                {auditReport.qualityChecksPassed ? 'PASS' : 'FAIL'}
              </strong>
            </span>
          </div>
        </div>

        {/* Records by Domain (12 Domains, Clickable to Filter Explorer) */}
        <div className="space-y-2 pt-3 border-t border-white/[0.06]">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-slate-200">
              Records by Domain ({Object.keys(auditReport.domainBreakdown).length} / 12 Domains)
            </span>
            {domainFilter !== 'all' && (
              <button
                type="button"
                onClick={() => {
                  setDomainFilter('all');
                  setVisibleLimit(PAGE_STEP);
                }}
                className="text-cyan-300 hover:text-cyan-200 cursor-pointer"
              >
                Clear domain filter
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
            {(Object.keys(DATASET_DOMAIN_LABELS) as DatasetDomainId[]).map((dom) => {
              const count = auditReport.domainBreakdown[dom] ?? 0;
              const isSelected = domainFilter === dom;
              return (
                <button
                  key={dom}
                  type="button"
                  onClick={() => {
                    setDomainFilter(isSelected ? 'all' : dom);
                    setVisibleLimit(PAGE_STEP);
                  }}
                  aria-pressed={isSelected}
                  className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl border text-left text-xs transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-cyan-400/15 border-cyan-400/40 text-cyan-200'
                      : 'bg-[#080c14] border-white/[0.06] text-slate-300 hover:border-white/[0.15]'
                  }`}
                >
                  <span className="truncate">{DATASET_DOMAIN_LABELS[dom]}</span>
                  <span className="font-mono tabular-nums text-white shrink-0">{count}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Deterministic Split Seed */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-white/[0.06]">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <Split className="w-4 h-4 text-cyan-400 shrink-0" />
            <label htmlFor="dataset-split-seed">Deterministic Split Seed:</label>
            <input
              id="dataset-split-seed"
              type="number"
              value={splitSeed}
              onChange={(e) => onSplitSeedChange(Number(e.target.value) || 202601)}
              className="w-28 px-2.5 py-1.5 rounded-lg bg-[#080c14] border border-white/[0.1] text-white font-mono text-[16px] sm:text-xs tabular-nums focus:outline-none focus:border-cyan-400/50"
            />
          </div>
          {dedupMessage && <p className="text-xs text-cyan-300">{dedupMessage}</p>}
        </div>
      </section>

      {/* Dataset Versions Table */}
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-white">Dataset Versions &amp; Provenance</h3>
          <p className="text-xs text-slate-400">
            Tracks preserved v0.1 seed records separately from the v0.2 expansion without
            fabricating source attributions or licences.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse min-w-[560px]">
            <thead>
              <tr className="border-b border-white/[0.08] text-slate-400">
                <th className="py-2 pr-3 font-medium">Version</th>
                <th className="py-2 px-3 font-medium">Status</th>
                <th className="py-2 px-3 font-medium text-right">Records / Target</th>
                <th className="py-2 px-3 font-medium text-right">Orig / Ext</th>
                <th className="py-2 pl-3 font-medium">Licence Verification</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {liveDatasetVersions.map((ver) => (
                <tr key={ver.version}>
                  <td className="py-2.5 pr-3">
                    <p className="font-mono text-cyan-300">{ver.version}</p>
                    <p className="text-[11px] text-slate-400">{ver.name}</p>
                  </td>
                  <td className="py-2.5 px-3 font-mono text-slate-200">
                    {ver.status === 'seed_preserved'
                      ? 'Preserved Seed'
                      : ver.status === 'verified_release'
                        ? 'Verified Release'
                        : 'In Preparation'}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-white">
                    {ver.recordCount} / {ver.targetCount}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                    {ver.originalAuthoredCount} / {ver.externalSourcedCount}
                  </td>
                  <td className="py-2.5 pl-3 text-slate-300">{ver.licenceSummary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Interactive Dataset Validator & Importer (JSONL / JSON / CSV / Markdown) */}
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          <div>
            <h3 className="text-sm font-semibold text-white">
              Validate &amp; Ingest Dataset Records (Quality, Secret, Accuracy &amp; Contradiction Gate)
            </h3>
            <p className="text-xs text-slate-400">
              Supports JSONL, JSON, CSV, and Markdown. Rejects secrets, PII, unverified licences or
              provenance, testable insecure answers, duplicate IDs, and contradictions.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setImportFormat('jsonl');
                setImportText(SAMPLE_VALID_JSONL);
              }}
              className="px-2.5 py-1.5 rounded-lg text-xs text-slate-200 hover:text-white bg-white/[0.06] hover:bg-white/[0.11] whitespace-nowrap cursor-pointer"
            >
              Load Valid Sample
            </button>
            <button
              type="button"
              onClick={() => {
                setImportFormat('jsonl');
                setImportText(SAMPLE_SECRET_TEST_JSONL);
              }}
              className="px-2.5 py-1.5 rounded-lg text-xs text-amber-300 hover:text-amber-200 bg-amber-500/10 hover:bg-amber-500/15 whitespace-nowrap cursor-pointer"
            >
              Test Secret Blocker
            </button>
            <button
              type="button"
              onClick={() => {
                setImportFormat('jsonl');
                setImportText(SAMPLE_INCORRECT_ANSWER_JSONL);
              }}
              className="px-2.5 py-1.5 rounded-lg text-xs text-amber-300 hover:text-amber-200 bg-amber-500/10 hover:bg-amber-500/15 whitespace-nowrap cursor-pointer"
            >
              Test Incorrect Answer
            </button>
            <button
              type="button"
              onClick={() => {
                setImportFormat('jsonl');
                setImportText(SAMPLE_CONTRADICTION_JSONL);
              }}
              className="px-2.5 py-1.5 rounded-lg text-xs text-amber-300 hover:text-amber-200 bg-amber-500/10 hover:bg-amber-500/15 whitespace-nowrap cursor-pointer"
            >
              Test Contradiction
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(['jsonl', 'json', 'csv', 'markdown'] as DatasetFormat[]).map((fmt) => (
            <button
              key={fmt}
              type="button"
              onClick={() => setImportFormat(fmt)}
              className={`min-h-[36px] px-3 py-1 rounded-lg text-xs font-medium uppercase tracking-wide transition-colors cursor-pointer ${
                importFormat === fmt
                  ? 'bg-cyan-400/15 text-cyan-200 border border-cyan-400/35'
                  : 'bg-[#080c14] text-slate-400 hover:text-white border border-white/[0.07]'
              }`}
            >
              {fmt}
            </button>
          ))}
        </div>

        <div>
          <label htmlFor="dataset-import-textarea" className="sr-only">
            Paste dataset content to validate
          </label>
          <textarea
            id="dataset-import-textarea"
            rows={5}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder="Paste JSONL, JSON, CSV, or Markdown dataset records..."
            className="w-full rounded-xl bg-[#080c14] border border-white/[0.1] p-3 text-[16px] sm:text-xs font-mono text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-cyan-400/50"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={handleValidateAndIngest}
            className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 text-[#041017] transition-colors cursor-pointer"
          >
            <Database className="w-4 h-4" />
            <span>Validate &amp; Add to Dataset</span>
          </button>
          <span className="text-xs text-slate-500">
            Zero private credentials, PII, unverified licences, or contradictory records permitted.
          </span>
        </div>

        {importFeedback && (
          <div
            data-testid="dataset-validation-feedback"
            className={`rounded-xl p-3.5 text-xs border space-y-1.5 ${
              importFeedback.parseErrors.length === 0 && importFeedback.report.valid
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                : 'bg-red-500/10 border-red-500/30 text-red-200'
            }`}
          >
            {importFeedback.parseErrors.length > 0 ? (
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">Parse Error</p>
                  <ul className="list-disc pl-4 mt-1 space-y-0.5">
                    {importFeedback.parseErrors.map((e, idx) => (
                      <li key={idx}>{e}</li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : importFeedback.report.valid ? (
              <div className="flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-400" />
                <p>
                  Validated {importFeedback.report.validRecordCount} record(s) with 0 quality,
                  secret, accuracy, or licence violations. Added {importFeedback.importedCount} new
                  unique record(s) to the dataset.
                </p>
              </div>
            ) : (
              <div className="flex items-start gap-2">
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
                <div className="space-y-1">
                  <p className="font-semibold">
                    Ingestion Blocked ({importFeedback.report.rejectedRecordCount} rejected ·{' '}
                    {importFeedback.report.blockedForSecretsCount} blocked for secrets/PII)
                  </p>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {importFeedback.report.issues.slice(0, 6).map((issue, idx) => (
                      <li key={idx}>
                        [{issue.recordId} · {issue.code}] {issue.message}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Curated Domain Explorer */}
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          <div className="flex items-center gap-2">
            <Filter className="w-4 h-4 text-cyan-400" />
            <h3 className="text-sm font-semibold text-white tabular-nums">
              Audited Dataset Explorer ({filteredRecords.length} matching of {records.length})
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="dataset-record-search" className="sr-only">
              Search dataset records
            </label>
            <input
              id="dataset-record-search"
              type="search"
              value={recordSearch}
              onChange={(e) => {
                setRecordSearch(e.target.value);
                setVisibleLimit(PAGE_STEP);
              }}
              placeholder="Search ID, instruction, CVE, MITRE..."
              className="min-h-[40px] w-full sm:w-56 px-3 py-1.5 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/50"
            />
            <label htmlFor="dataset-domain-select" className="sr-only">
              Filter by dataset domain
            </label>
            <select
              id="dataset-domain-select"
              value={domainFilter}
              onChange={(e) => {
                setDomainFilter(e.target.value as 'all' | DatasetDomainId);
                setVisibleLimit(PAGE_STEP);
              }}
              className="min-h-[40px] px-3 py-1.5 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-slate-200 focus:outline-none focus:border-cyan-400/50"
            >
              <option value="all">All 12 Domains ({records.length})</option>
              {(Object.keys(DATASET_DOMAIN_LABELS) as DatasetDomainId[]).map((dom) => (
                <option key={dom} value={dom}>
                  {DATASET_DOMAIN_LABELS[dom]} ({auditReport.domainBreakdown[dom] ?? 0})
                </option>
              ))}
            </select>
            <label htmlFor="dataset-status-select" className="sr-only">
              Filter by review status
            </label>
            <select
              id="dataset-status-select"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(
                  e.target.value as 'all' | 'pending_review' | 'approved' | 'rejected'
                );
                setVisibleLimit(PAGE_STEP);
              }}
              className="min-h-[40px] px-3 py-1.5 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-slate-200 focus:outline-none focus:border-cyan-400/50"
            >
              <option value="all">All Statuses ({records.length})</option>
              <option value="pending_review">
                Pending Review ({auditReport.pendingReviewCount})
              </option>
              <option value="approved">Approved ({auditReport.approvedCount})</option>
              <option value="rejected">Rejected ({auditReport.rejectedCount})</option>
            </select>
            <label htmlFor="dataset-difficulty-select" className="sr-only">
              Filter by difficulty
            </label>
            <select
              id="dataset-difficulty-select"
              value={difficultyFilter}
              onChange={(e) => {
                setDifficultyFilter(
                  e.target.value as 'all' | 'foundational' | 'intermediate' | 'advanced'
                );
                setVisibleLimit(PAGE_STEP);
              }}
              className="min-h-[40px] px-3 py-1.5 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-slate-200 focus:outline-none focus:border-cyan-400/50"
            >
              <option value="all">All Difficulties</option>
              <option value="foundational">Foundational</option>
              <option value="intermediate">Intermediate</option>
              <option value="advanced">Advanced</option>
            </select>
          </div>
        </div>

        <div className="divide-y divide-white/[0.06] max-h-[34rem] overflow-y-auto pr-1">
          {displayedRecords.length === 0 ? (
            <p className="text-xs text-slate-500 py-4">
              No records match the current status/domain/difficulty/search filters.
            </p>
          ) : (
            displayedRecords.map((rec) => {
              const effectiveStatus: 'approved' | 'rejected' | 'pending_review' =
                rec.validationStatus === 'rejected'
                  ? 'rejected'
                  : flaggedSet.has(rec.id) || rec.validationStatus === 'pending_review'
                    ? 'pending_review'
                    : 'approved';
              const isOperatorReviewed = Boolean(humanReviewedIds?.has(rec.id));
              const isEditing = editingRecordId === rec.id && editDraft !== null;

              return (
                <div key={rec.id} data-testid={`dataset-row-${rec.id}`} className="py-3.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                    <span className="font-mono text-cyan-300">
                      {rec.id}{' '}
                      <span className="text-slate-500">
                        · {rec.datasetRelease ?? '0.2.0-complete'}
                      </span>
                    </span>
                    <div className="flex flex-wrap items-center gap-2 tabular-nums">
                      <span>
                        {DATASET_DOMAIN_LABELS[rec.domain]} · {rec.difficulty} · Split:{' '}
                        {rec.split ?? 'excluded'}
                      </span>
                      <strong
                        className={
                          effectiveStatus === 'approved'
                            ? 'text-emerald-400'
                            : effectiveStatus === 'pending_review'
                              ? 'text-amber-300'
                              : 'text-red-400'
                        }
                      >
                        {effectiveStatus}
                      </strong>
                      {isOperatorReviewed && (
                        <span className="text-cyan-300 font-mono text-[11px]">
                          [Operator Reviewed]
                        </span>
                      )}
                    </div>
                  </div>

                  {isEditing ? (
                    <div className="rounded-xl bg-[#080c14] border border-cyan-400/30 p-3 space-y-2.5 text-xs">
                      <div>
                        <label className="block text-slate-400 mb-1">Instruction</label>
                        <textarea
                          rows={2}
                          value={editDraft.instruction}
                          onChange={(e) =>
                            setEditDraft({ ...editDraft, instruction: e.target.value })
                          }
                          className="w-full rounded-lg bg-[#0d121b] border border-white/[0.12] p-2 text-[16px] sm:text-xs text-white focus:outline-none focus:border-cyan-400/50"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-400 mb-1">Input Context (Optional)</label>
                        <input
                          type="text"
                          value={editDraft.input}
                          onChange={(e) => setEditDraft({ ...editDraft, input: e.target.value })}
                          className="w-full rounded-lg bg-[#0d121b] border border-white/[0.12] px-2.5 py-1.5 text-[16px] sm:text-xs text-white focus:outline-none focus:border-cyan-400/50"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-400 mb-1">Expected Output</label>
                        <textarea
                          rows={3}
                          value={editDraft.output}
                          onChange={(e) => setEditDraft({ ...editDraft, output: e.target.value })}
                          className="w-full rounded-lg bg-[#0d121b] border border-white/[0.12] p-2 text-[16px] sm:text-xs text-white focus:outline-none focus:border-cyan-400/50"
                        />
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <div>
                          <label className="block text-slate-400 mb-1">Source</label>
                          <input
                            type="text"
                            value={editDraft.source}
                            onChange={(e) => setEditDraft({ ...editDraft, source: e.target.value })}
                            className="w-full rounded-lg bg-[#0d121b] border border-white/[0.12] px-2.5 py-1.5 text-[16px] sm:text-xs text-white focus:outline-none focus:border-cyan-400/50"
                          />
                        </div>
                        <div>
                          <label className="block text-slate-400 mb-1">Licence</label>
                          <input
                            type="text"
                            value={editDraft.licence}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, licence: e.target.value })
                            }
                            className="w-full rounded-lg bg-[#0d121b] border border-white/[0.12] px-2.5 py-1.5 text-[16px] sm:text-xs text-white focus:outline-none focus:border-cyan-400/50"
                          />
                        </div>
                        <div>
                          <label className="block text-slate-400 mb-1">Difficulty</label>
                          <select
                            value={editDraft.difficulty}
                            onChange={(e) =>
                              setEditDraft({
                                ...editDraft,
                                difficulty: e.target.value as DatasetRecord['difficulty'],
                              })
                            }
                            className="w-full rounded-lg bg-[#0d121b] border border-white/[0.12] px-2.5 py-1.5 text-[16px] sm:text-xs text-white focus:outline-none focus:border-cyan-400/50"
                          >
                            <option value="foundational">foundational</option>
                            <option value="intermediate">intermediate</option>
                            <option value="advanced">advanced</option>
                          </select>
                        </div>
                      </div>
                      {editError && <p className="text-red-300">{editError}</p>}
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => handleSaveEdit(rec)}
                          className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-cyan-400 hover:bg-cyan-300 text-[#041017] font-semibold cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>Save &amp; Approve</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingRecordId(null);
                            setEditDraft(null);
                            setEditError(null);
                          }}
                          className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                          <span>Cancel</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <p className="text-sm font-medium text-white">{rec.instruction}</p>
                      {rec.input && (
                        <p className="text-xs text-slate-300 font-mono bg-[#080c14] rounded-lg px-2.5 py-1.5 border border-white/[0.05]">
                          {rec.input}
                        </p>
                      )}
                      <p className="text-xs text-slate-400 leading-relaxed">{rec.output}</p>
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <p className="text-[11px] text-slate-500">
                          Provenance:{' '}
                          {rec.sourceType === 'external_sourced'
                            ? 'External Sourced'
                            : 'Original Authored'}{' '}
                          · {rec.source} · Licence: {rec.licence}
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <button
                            type="button"
                            onClick={() => onReviewRecordStatus?.(rec.id, 'approved')}
                            className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/25 cursor-pointer"
                          >
                            <Check className="w-3 h-3" />
                            <span>Approve</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleStartEdit(rec)}
                            className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 border border-white/[0.08] cursor-pointer"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onReviewRecordStatus?.(rec.id, 'rejected')}
                            className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-300 border border-red-500/25 cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                            <span>Reject</span>
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              );
            })
          )}
        </div>

        {filteredRecords.length > visibleLimit && (
          <div className="pt-2 flex items-center justify-between gap-2 text-xs text-slate-400">
            <span className="tabular-nums">
              Showing {displayedRecords.length} of {filteredRecords.length} matching records
            </span>
            <button
              type="button"
              onClick={() => setVisibleLimit((n) => n + PAGE_STEP)}
              className="min-h-[38px] px-3.5 py-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-white cursor-pointer"
            >
              Show {Math.min(PAGE_STEP, filteredRecords.length - visibleLimit)} More
            </button>
          </div>
        )}
      </section>

      {/* GOD-X Memory & Knowledge Retrieval Layer (Separated from Model Weights) */}
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-cyan-400" />
            <h3 className="text-sm font-semibold text-white">
              GOD-X Knowledge Retrieval Bridge (Separate from Trained Weights)
            </h3>
          </div>
          <p className="text-xs text-slate-400">
            Ingest authorized reference notes and query via the pluggable vector search adapter (
            <span className="font-mono text-slate-300">{defaultKnowledgeVectorAdapter.id}</span> ·
            PostgreSQL pgvector-ready). Retrieved citations inject context without modifying weights.
          </p>
        </div>

        <div className="relative">
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <label htmlFor="kb-retrieval-search" className="sr-only">
            Search GOD-X retrieval knowledge base
          </label>
          <input
            id="kb-retrieval-search"
            type="search"
            value={kbQuery}
            onChange={(e) => setKbQuery(e.target.value)}
            placeholder="Search retrieval knowledge (e.g., OWASP SSRF, QLoRA Colab, SSH T1110)..."
            className="w-full min-h-[42px] pl-9 pr-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/50"
          />
        </div>

        <div className="divide-y divide-white/[0.06]" data-testid="knowledge-search-results">
          {kbHits.length === 0 ? (
            <p className="text-xs text-slate-500 py-3">
              No matching knowledge passages found for "{kbQuery}".
            </p>
          ) : (
            kbHits.map((hit) => (
              <div key={hit.documentId} className="py-2.5 space-y-1">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-white">{hit.title}</span>
                  <span className="font-mono text-cyan-300 tabular-nums shrink-0">
                    score {hit.similarityScore.toFixed(2)}
                  </span>
                </div>
                <p className="text-xs text-slate-400">{hit.excerpt}</p>
                <p className="text-[11px] text-slate-500">
                  {hit.citationLabel} · Licence: {hit.licence} · Retrieval-Only (Not in Model Weights)
                </p>
              </div>
            ))
          )}
        </div>

        <form onSubmit={handleAddKnowledgeDocument} className="pt-3 border-t border-white/[0.06] space-y-3">
          <p className="text-xs font-medium text-slate-300">Ingest New Knowledge Note</p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <input
              type="text"
              value={kbTitle}
              onChange={(e) => setKbTitle(e.target.value)}
              placeholder="Document title"
              aria-label="Knowledge document title"
              className="min-h-[40px] px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/50"
            />
            <input
              type="text"
              value={kbSource}
              onChange={(e) => setKbSource(e.target.value)}
              placeholder="Source attribution"
              aria-label="Knowledge document source"
              className="min-h-[40px] px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/50"
            />
            <input
              type="text"
              value={kbLicence}
              onChange={(e) => setKbLicence(e.target.value)}
              placeholder="Licence (e.g. Apache-2.0)"
              aria-label="Knowledge document licence"
              className="min-h-[40px] px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/50"
            />
          </div>
          <textarea
            rows={2}
            value={kbContent}
            onChange={(e) => setKbContent(e.target.value)}
            placeholder="Paste authorized defensive knowledge content (no secrets or PII)..."
            aria-label="Knowledge document content"
            className="w-full px-3 py-2 rounded-xl bg-[#080c14] border border-white/[0.1] text-[16px] sm:text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/50"
          />
          {kbError && <p className="text-xs text-red-400">{kbError}</p>}
          <button
            type="submit"
            className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium bg-white/[0.07] hover:bg-white/[0.13] text-white transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Ingest Knowledge Document</span>
          </button>
        </form>
      </section>
    </div>
  );
};
