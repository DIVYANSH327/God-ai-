import type { DatasetDomainId, KnowledgeDocument, KnowledgeSearchHit } from './types.ts';

/**
 * GOD-X Memory & Knowledge Retrieval Layer (Layer A).
 *
 * Architectural invariant:
 *   Retrieval-based knowledge is strictly separated from trained LLM weights.
 *   Every retrieved passage carries an explicit source citation and storageLayer tag.
 *   Supports pluggable VectorSearchAdapter (local TF-IDF cosine now; pgvector / Gemini embeddings later).
 */

export interface VectorSearchAdapter {
  readonly id: string;
  readonly name: string;
  readonly mode: 'lexical_tfidf_local' | 'pgvector_postgres_future' | 'firestore_bridge';
  search(query: string, documents: ReadonlyArray<KnowledgeDocument>, topK?: number): KnowledgeSearchHit[];
}

export const INITIAL_GODX_KNOWLEDGE_DOCS: ReadonlyArray<KnowledgeDocument> = [
  {
    id: 'kb_godx_arch_001',
    title: 'GOD-X Three-Layer LLM Separation Policy',
    domain: 'ai_machine_learning',
    source: 'GOD-X Architecture Charter v0.1',
    licence: 'Apache-2.0',
    updatedAtIso: '2026-12-05T00:00:00Z',
    tags: ['architecture', 'weights-vs-rag', 'honesty'],
    storageLayer: 'retrieval_knowledge_base',
    content:
      'GOD-X separates the Intelligence Platform (agents, memory, retrieval, security), GOD-X LLM (open-weight base models, datasets, LoRA/QLoRA weights, held-out evaluations), and Model Runtime (provider abstraction, hosted dev Gemini, future Ollama). Retrieval documents supply cited context at inference time and are never claimed to be trained model weights.',
  },
  {
    id: 'kb_owasp_api_002',
    title: 'OWASP API Security Checklist for Multi-Tenant Express Services',
    domain: 'owasp',
    source: 'GOD-X Defensive Engineering Reference',
    licence: 'Apache-2.0',
    updatedAtIso: '2026-12-05T00:00:00Z',
    tags: ['owasp', 'express', 'auth', 'ssrf'],
    storageLayer: 'retrieval_knowledge_base',
    content:
      'Every protected API route must verify cryptographically signed identity tokens on the server, enforce per-UID rate limits, validate all request body types and payload sizes, block private/loopback SSRF targets, and enforce strict ownership checks so Tenant A cannot query Tenant B records.',
  },
  {
    id: 'kb_mitre_soc_003',
    title: 'Linux SSH & Persistence Incident Triage Playbook',
    domain: 'incident_response',
    source: 'GOD-X SOC Playbook Library',
    licence: 'Apache-2.0',
    updatedAtIso: '2026-12-05T00:00:00Z',
    tags: ['mitre', 'ssh', 't1110', 't1053.003', 'soc'],
    storageLayer: 'retrieval_knowledge_base',
    content:
      'When investigating suspected SSH brute-force (MITRE T1110) followed by valid account login (T1078), inspect /var/log/auth.log, review ~/.ssh/authorized_keys, audit crontab/systemd timers (T1053.003), list active listeners via `ss -tulnp`, preserve forensic logs, and rotate compromised keys before returning the node to service.',
  },
  {
    id: 'kb_qlora_colab_004',
    title: 'Phone-First QLoRA Fine-Tuning Playbook (Colab Free T4 & Kaggle)',
    domain: 'ai_machine_learning',
    source: 'GOD-X ML Ops Guide v0.1',
    licence: 'Apache-2.0',
    updatedAtIso: '2026-12-05T00:00:00Z',
    tags: ['qlora', 'colab', 'kaggle', 'peft', 'trl', 'iphone'],
    storageLayer: 'retrieval_knowledge_base',
    content:
      'Never download multi-gigabyte open-weight checkpoints onto an iPhone or browser. Manage dataset validation and hyperparameter configs from GOD-X, export JSONL + `.ipynb`, and execute 4-bit NF4 QLoRA (bitsandbytes + PEFT + TRL SFTTrainer with gradient_checkpointing=True) manually on Google Colab Free T4 (15 GB VRAM) or Kaggle Free T4x2. Free GPUs have session/weekly quotas and are not guaranteed SLA.',
  },
  {
    id: 'kb_crypto_kms_005',
    title: 'Authenticated Encryption & Envelope Key Management Notes',
    domain: 'secure_programming',
    source: 'GOD-X Quantum Shield & KMS Reference',
    licence: 'Apache-2.0',
    updatedAtIso: '2026-12-05T00:00:00Z',
    tags: ['aes-256-gcm', 'kms', 'ml-kem', 'crypto'],
    storageLayer: 'retrieval_knowledge_base',
    content:
      'Enforce strict 12-byte IV and 16-byte authentication tag validation for AES-256-GCM. Wrap data encryption keys with managed Cloud KMS in production, fail closed if durable security state or KMS is unreachable, and store cryptographic audit events persistently.',
  },
];

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2);
}

/**
 * Deterministic cosine-weighted lexical vector search adapter.
 * Designed as a clean drop-in abstraction alongside future PostgreSQL pgvector
 * or Gemini embedding vector search without coupling retrieval to model weights.
 */
export class LocalLexicalVectorAdapter implements VectorSearchAdapter {
  public readonly id = 'local-lexical-tfidf';
  public readonly name = 'GOD-X Local Lexical Vector Adapter (pgvector-ready interface)';
  public readonly mode = 'lexical_tfidf_local' as const;

  public search(
    query: string,
    documents: ReadonlyArray<KnowledgeDocument>,
    topK = 3
  ): KnowledgeSearchHit[] {
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0 || documents.length === 0) {
      return [];
    }

    const docTokenSets = documents.map((doc) => {
      const tokens = tokenize(`${doc.title} ${doc.tags.join(' ')} ${doc.content}`);
      const tf = new Map<string, number>();
      for (const t of tokens) {
        tf.set(t, (tf.get(t) ?? 0) + 1);
      }
      return { doc, tf, totalTokens: Math.max(1, tokens.length) };
    });

    const docFreq = new Map<string, number>();
    for (const q of new Set(queryTokens)) {
      let count = 0;
      for (const item of docTokenSets) {
        if (item.tf.has(q)) count += 1;
      }
      docFreq.set(q, count);
    }

    const scored: KnowledgeSearchHit[] = [];
    const totalDocs = documents.length;

    for (const item of docTokenSets) {
      let score = 0;
      for (const q of new Set(queryTokens)) {
        const freq = item.tf.get(q) ?? 0;
        if (freq > 0) {
          const idf = Math.log((totalDocs + 1) / ((docFreq.get(q) ?? 0) + 1)) + 1;
          const titleBonus = item.doc.title.toLowerCase().includes(q) ? 1.5 : 1.0;
          score += (freq / Math.sqrt(item.totalTokens)) * idf * titleBonus;
        }
      }

      if (score > 0) {
        const normalizedScore = Math.min(0.99, Number((1 - Math.exp(-score * 0.7)).toFixed(3)));
        scored.push({
          documentId: item.doc.id,
          title: item.doc.title,
          domain: item.doc.domain,
          source: item.doc.source,
          licence: item.doc.licence,
          excerpt:
            item.doc.content.length > 240
              ? `${item.doc.content.slice(0, 237)}...`
              : item.doc.content,
          similarityScore: normalizedScore,
          citationLabel: `[KB:${item.doc.id}] ${item.doc.title} (${item.doc.source})`,
          separatedFromWeights: true,
        });
      }
    }

    return scored
      .sort((a, b) => b.similarityScore - a.similarityScore)
      .slice(0, Math.max(1, Math.min(topK, 10)));
  }
}

export const defaultKnowledgeVectorAdapter = new LocalLexicalVectorAdapter();

export function createKnowledgeDocument(input: {
  title: string;
  domain: DatasetDomainId;
  source: string;
  licence: string;
  content: string;
  tags?: string[];
}): { valid: boolean; document?: KnowledgeDocument; error?: string } {
  const title = input.title.trim();
  const source = input.source.trim();
  const licence = input.licence.trim();
  const content = input.content.trim();

  if (title.length < 4 || title.length > 140) {
    return { valid: false, error: 'Document title must be between 4 and 140 characters.' };
  }
  if (!source || !licence) {
    return { valid: false, error: 'Source attribution and licence metadata are required.' };
  }
  if (content.length < 25 || content.length > 12_000) {
    return { valid: false, error: 'Document content must be between 25 and 12,000 characters.' };
  }

  return {
    valid: true,
    document: {
      id: `kb_custom_${Date.now().toString(36)}`,
      title,
      domain: input.domain,
      source,
      licence,
      updatedAtIso: new Date().toISOString(),
      content,
      tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 8),
      storageLayer: 'retrieval_knowledge_base',
    },
  };
}
