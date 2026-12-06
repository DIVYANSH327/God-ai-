import type { ModelRuntimeId, RuntimeProviderDescriptor } from './types.ts';
import { checkModelRuntimeCompatibility, getModelCandidateById } from './modelCatalogue.ts';

export interface RuntimeSelectionDecision {
  provider: RuntimeProviderDescriptor;
  baseModelId: string;
  baseModelName: string;
  compatibleWithSelectedBase: boolean;
  compatibilityNote: string;
  canExecuteInferenceNow: boolean;
  executionNotice: string;
}

export interface OllamaEndpointValidation {
  valid: boolean;
  normalizedUrl?: string;
  error?: string;
}

export const HOSTED_DEV_GEMINI_MODEL = 'gemini-4-hydrogen';

/**
 * GOD-X Model Runtime Provider Registry (Layer C).
 * Strictly distinguishes third-party hosted inference from future custom GOD-X weights.
 */
export function buildRuntimeProviderDescriptors(options?: {
  geminiConfigured?: boolean;
  ollamaEnrolledNodes?: number;
  customWeightsAvailable?: boolean;
}): RuntimeProviderDescriptor[] {
  const geminiConfigured = Boolean(options?.geminiConfigured);
  const ollamaEnrolledNodes = options?.ollamaEnrolledNodes ?? 0;
  const customWeightsAvailable = Boolean(options?.customWeightsAvailable);

  return [
    {
      id: 'gemini_hosted_dev',
      name: `Hosted Development Provider (${HOSTED_DEV_GEMINI_MODEL})`,
      roleLabel: 'Early Phone-First Dev Runtime',
      isThirdPartyHosted: true,
      isCustomTrainedGodxModel: false,
      availableNow: geminiConfigured,
      statusLabel: geminiConfigured
        ? 'Configured (Hosted Third-Party API)'
        : 'Server GEMINI_API_KEY Not Configured',
      streamingSupported: true,
      requiresAuth: true,
      freeTierNotes:
        'Uses existing GOD-X server Gemini integration. Free tier has strict rate/daily quotas and is not guaranteed SLA capacity.',
      costWarning:
        'Never upgrades billing automatically. Stay on free-tier models (gemini-4-hydrogen) unless you explicitly approve paid usage.',
      honestyDisclosure:
        'This is a third-party hosted Gemini model used during early development—NOT a custom-trained GOD-X LLM.',
    },
    {
      id: 'huggingface_colab_qlora',
      name: 'Google Colab Free T4 Notebook Target',
      roleLabel: 'External Training Environment',
      isThirdPartyHosted: true,
      isCustomTrainedGodxModel: false,
      availableNow: false,
      statusLabel: 'External Notebook Export Ready (Manual Launch Required)',
      streamingSupported: false,
      requiresAuth: false,
      freeTierNotes:
        'Free Colab T4 (15 GB VRAM) offers opportunistic GPU access with idle timeouts and dynamic daily limits—not guaranteed uptime.',
      costWarning:
        'GOD-X never launches Colab/cloud GPU sessions automatically. Review and run exported notebooks manually on the free tier.',
      honestyDisclosure:
        'External training target for PyTorch + Transformers + PEFT + TRL QLoRA. Does not execute inside your iPhone or browser.',
    },
    {
      id: 'kaggle_notebook_qlora',
      name: 'Kaggle Free GPU Notebook Target',
      roleLabel: 'External Training & Eval Environment',
      isThirdPartyHosted: true,
      isCustomTrainedGodxModel: false,
      availableNow: false,
      statusLabel: 'External Notebook Export Ready (Manual Launch Required)',
      streamingSupported: false,
      requiresAuth: false,
      freeTierNotes:
        'Kaggle typically offers free weekly GPU quota (T4 x2 / P100, subject to Kaggle account verification and quota changes).',
      costWarning:
        'Free quota only; GOD-X never provisions paid Kaggle/GCP accelerator upgrades.',
      honestyDisclosure:
        'External notebook execution environment for QLoRA fine-tuning and open-weight held-out evaluation.',
    },
    {
      id: 'ollama_local_future',
      name: 'Ollama Local Runtime Adapter',
      roleLabel: 'Future Laptop Local Execution',
      isThirdPartyHosted: false,
      isCustomTrainedGodxModel: false,
      availableNow: ollamaEnrolledNodes > 0,
      statusLabel:
        ollamaEnrolledNodes > 0
          ? `Connected (${ollamaEnrolledNodes} enrolled node)`
          : 'Unpaired — Ready for Future Laptop (Ollama)',
      streamingSupported: true,
      requiresAuth: true,
      freeTierNotes:
        '100% free local inference once you purchase a laptop (8–16 GB+ RAM / GPU) and enroll an authenticated Ollama bridge.',
      costWarning: 'Zero cloud API cost once running locally on your own hardware.',
      honestyDisclosure:
        'Ollama adapter is wired for future local open-weight & GOD-X GGUF execution; currently offline until a laptop node is enrolled.',
    },
    {
      id: 'godx_custom_weights_future',
      name: 'GOD-X Custom Fine-Tuned Weights',
      roleLabel: 'Target Custom LLM (v0.3+)',
      isThirdPartyHosted: false,
      isCustomTrainedGodxModel: true,
      availableNow: customWeightsAvailable,
      statusLabel: customWeightsAvailable
        ? 'Verified Custom Weights Loaded'
        : 'Not Trained Yet — Locked Until v0.3 LoRA Run',
      streamingSupported: true,
      requiresAuth: true,
      freeTierNotes:
        'Will serve your independently curated & QLoRA-fine-tuned GOD-X weights via Ollama or self-hosted inference.',
      costWarning: 'Requires zero paid cloud spend when trained on free Colab/Kaggle and run on Ollama.',
      honestyDisclosure:
        'No custom GOD-X weights have been trained or evaluated yet. Status updates only after real v0.3 checkpoints exist.',
    },
  ];
}

export function selectRuntimeProvider(params: {
  providerId: ModelRuntimeId;
  baseModelId: string;
  geminiConfigured?: boolean;
  ollamaEnrolledNodes?: number;
  customWeightsAvailable?: boolean;
}): RuntimeSelectionDecision {
  const providers = buildRuntimeProviderDescriptors(params);
  const provider =
    providers.find((p) => p.id === params.providerId) ?? providers[0];
  const baseModel = getModelCandidateById(params.baseModelId);
  const compat = checkModelRuntimeCompatibility(params.baseModelId, provider.id);

  let canExecuteInferenceNow = false;
  let executionNotice = '';

  if (provider.id === 'gemini_hosted_dev') {
    canExecuteInferenceNow = provider.availableNow;
    executionNotice = provider.availableNow
      ? `Executing via third-party hosted ${HOSTED_DEV_GEMINI_MODEL} for early development while targeting ${baseModel?.name ?? params.baseModelId} for future QLoRA fine-tuning.`
      : 'Hosted Gemini provider is unavailable until server GEMINI_API_KEY is configured.';
  } else if (provider.id === 'ollama_local_future') {
    canExecuteInferenceNow = provider.availableNow && compat.compatible;
    executionNotice = canExecuteInferenceNow
      ? `Connected to enrolled Ollama node running ${baseModel?.ollamaTag ?? params.baseModelId}.`
      : 'Ollama local node is not paired yet. Connect your future laptop node or switch to Hosted Dev Provider for interactive queries.';
  } else if (provider.id === 'godx_custom_weights_future') {
    canExecuteInferenceNow = false;
    executionNotice =
      'No custom-trained GOD-X weights exist yet (currently v0.1 Foundation). Complete v0.2 dataset curation and v0.3 external QLoRA training first.';
  } else {
    canExecuteInferenceNow = false;
    executionNotice =
      'External notebook targets (Colab / Kaggle) execute asynchronously outside GOD-X. Export the training notebook and run it manually.';
  }

  return {
    provider,
    baseModelId: params.baseModelId,
    baseModelName: baseModel?.name ?? params.baseModelId,
    compatibleWithSelectedBase: compat.compatible,
    compatibilityNote: compat.note,
    canExecuteInferenceNow,
    executionNotice,
  };
}

/**
 * Validates a future Ollama endpoint configuration safely.
 * Blocks metadata IPs, non-HTTP(S) schemes, credentials in URLs, and raw private LAN SSRF
 * from cloud servers while documenting the mTLS tunnel format.
 */
export function validateFutureOllamaEndpoint(rawUrl: string): OllamaEndpointValidation {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'Ollama relay URL cannot be empty.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Enter a valid HTTPS Ollama tunnel URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: 'Remote Ollama bridges must use HTTPS (mTLS/TLS tunnel). Plain HTTP is blocked.',
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      error: 'Do not embed credentials directly inside the Ollama URL.',
    };
  }
  const host = parsed.hostname.toLowerCase();
  const blockedPatterns = [
    /^localhost$/i,
    /^127\./,
    /^169\.254\./,
    /^10\./,
    /^192\.168\./,
    /^172\.(1[6-9]|2\d|3[0-1])\./,
    /^0\.0\.0\.0$/,
    /^\[?::1\]?$/,
    /metadata\.google\.internal$/i,
  ];
  if (blockedPatterns.some((re) => re.test(host))) {
    return {
      valid: false,
      error:
        'Cloud backend cannot reach loopback, link-local, or private RFC1918 addresses directly. Use an authenticated outbound HTTPS/WSS tunnel.',
    };
  }
  return { valid: true, normalizedUrl: `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}` };
}
