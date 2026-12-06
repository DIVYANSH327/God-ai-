import type {
  ArchitectureLayerSpec,
  ModelVersionMilestone,
  OpenWeightModelCandidate,
} from './types';

export const GODX_LLM_SUBSYSTEM_VERSION = '0.1.0-foundation';

/**
 * Three strictly independent architectural layers.
 * GOD-X NEVER labels the Intelligence Platform or a third-party hosted provider
 * as a newly trained custom LLM until custom weights have been trained and evaluated.
 */
export const GODX_THREE_LAYER_ARCHITECTURE: ReadonlyArray<ArchitectureLayerSpec> = [
  {
    id: 'platform',
    code: 'A',
    name: 'GOD-X Intelligence Platform',
    tagline: 'Multi-agent orchestration, memory, knowledge retrieval, tools & security guardrails',
    currentStatus: 'Operational (Existing GOD-X Platform)',
    responsibilities: [
      'Multi-agent planning, tool routing, and conversation management',
      'Authorized Cloud Firestore memory and retrieval-only knowledge base',
      'Quantum Shield post-quantum cryptography, Sentinel defense, and Emergency Stop',
      'Human-approved scope enforcement and zero unrestricted shell execution',
    ],
    honestyBoundary:
      'Platform orchestration and RAG retrieval remain separate from trained model weights.',
  },
  {
    id: 'llm',
    code: 'B',
    name: 'GOD-X LLM',
    tagline: 'Open-weight base model selection, curated datasets, LoRA/QLoRA fine-tuning & benchmarks',
    currentStatus: 'v0.1 Foundation Ready — 0 Custom Weights Trained Yet',
    responsibilities: [
      'Permissively licensed open-weight base model evaluation & catalogue',
      'GOD-X Data Factory with secret scanning, deduplication, and held-out splits',
      'External Colab/Kaggle PyTorch + Transformers + PEFT + TRL QLoRA training notebooks',
      'Independent held-out evaluation suite & strict version promotion gates',
    ],
    honestyBoundary:
      'Custom GOD-X weights do not exist until v0.3 LoRA fine-tuning is executed externally and verified in v0.4.',
  },
  {
    id: 'runtime',
    code: 'C',
    name: 'GOD-X Model Runtime',
    tagline: 'Provider abstraction across hosted dev inference, future Ollama laptop nodes & model switching',
    currentStatus: 'Hosted Dev Provider Active · Local Ollama Unpaired',
    responsibilities: [
      'Unified ModelRuntimeProvider interface with compatibility checks',
      'Server-side hosted Gemini inference for early phone-first workflow development',
      'Ollama-compatible adapter prepared for future local laptop execution',
      'Streaming responses and explicit provenance tagging on every completion',
    ],
    honestyBoundary:
      'Early hosted responses come from configured third-party Gemini APIs, never misrepresented as custom GOD-X weights.',
  },
];

/**
 * Curated open-weight base model catalogue with accurate parameter counts,
 * licences, commercial-use conditions, context lengths, hardware requirements,
 * vision/tool-calling capabilities, and runtime compatibility.
 *
 * IMPORTANT: No model weights are ever downloaded into the browser or iPhone.
 */
export const OPEN_WEIGHT_MODEL_CATALOGUE: ReadonlyArray<OpenWeightModelCandidate> = [
  {
    id: 'qwen2.5-7b-instruct',
    name: 'Qwen2.5-7B-Instruct',
    family: 'Qwen',
    huggingFaceId: 'Qwen/Qwen2.5-7B-Instruct',
    ollamaTag: 'qwen2.5:7b-instruct',
    parameterCountBillions: 7.6,
    parameterLabel: '7.6B',
    licence: 'Apache-2.0',
    licenceUrl: 'https://huggingface.co/Qwen/Qwen2.5-7B-Instruct/blob/main/LICENSE',
    commercialUseAllowed: true,
    commercialConditions:
      'Permissive Apache-2.0 licence. Commercial use, fine-tuning, and weight redistribution permitted with copyright/licence notice.',
    contextLengthTokens: 131_072,
    visionSupport: false,
    toolCallingSupport: 'native',
    hardwareRequirements: {
      fp16TrainingVramGb: 32,
      qlora4BitTrainingVramGb: 11.5,
      gguf4BitInferenceRamGb: 6.0,
      colabFreeT4Fit: true,
      kaggleT4x2Fit: true,
      iphoneLocalExecutionAllowed: false,
      iphoneNote: 'Do not download weights onto iPhone; orchestrate Colab/Kaggle QLoRA remotely.',
    },
    inferenceOptions: [
      'External Colab T4 / Kaggle T4x2 (4-bit NF4 via Transformers/bitsandbytes)',
      'Future Laptop Local Execution via Ollama (Q4_K_M ~4.7 GB)',
      'Future Self-Hosted vLLM / llama.cpp server',
    ],
    runtimeCompatibility: [
      {
        runtimeId: 'huggingface_colab_qlora',
        compatible: true,
        note: 'Fits Google Colab Free T4 (15 GB VRAM) with 4-bit QLoRA + gradient checkpointing (seq <= 2048).',
      },
      {
        runtimeId: 'kaggle_notebook_qlora',
        compatible: true,
        note: 'Fits Kaggle Free T4x2 / P100 (16 GB VRAM) cleanly using PEFT + TRL SFTTrainer.',
      },
      {
        runtimeId: 'ollama_local_future',
        compatible: true,
        note: 'Export merged LoRA adapter to GGUF Q4_K_M and run via `ollama create godx-llm -f Modelfile`.',
      },
      {
        runtimeId: 'gemini_hosted_dev',
        compatible: false,
        note: 'Not hosted on Gemini API; Gemini serves as temporary hosted dev provider while Qwen2.5 is the target open-weight base.',
      },
      {
        runtimeId: 'godx_custom_weights_future',
        compatible: true,
        note: 'Primary recommended base candidate for GOD-X LLM v0.3 cybersecurity LoRA fine-tuning.',
      },
    ],
    recommendedForCybersecurity: true,
    rationale:
      'Strong coding, Linux/Python reasoning, native tool-calling templates, Apache-2.0 licence, and reliable 4-bit QLoRA fit on free 15–16 GB GPUs.',
  },
  {
    id: 'qwen2.5-3b-instruct',
    name: 'Qwen2.5-3B-Instruct',
    family: 'Qwen',
    huggingFaceId: 'Qwen/Qwen2.5-3B-Instruct',
    ollamaTag: 'qwen2.5:3b-instruct',
    parameterCountBillions: 3.1,
    parameterLabel: '3.1B',
    licence: 'Apache-2.0',
    licenceUrl: 'https://huggingface.co/Qwen/Qwen2.5-3B-Instruct/blob/main/LICENSE',
    commercialUseAllowed: true,
    commercialConditions:
      'Permissive Apache-2.0 licence. Commercial use and derivative fine-tunes permitted with notice.',
    contextLengthTokens: 32_768,
    visionSupport: false,
    toolCallingSupport: 'native',
    hardwareRequirements: {
      fp16TrainingVramGb: 16,
      qlora4BitTrainingVramGb: 6.5,
      gguf4BitInferenceRamGb: 3.2,
      colabFreeT4Fit: true,
      kaggleT4x2Fit: true,
      iphoneLocalExecutionAllowed: false,
      iphoneNote: 'Manage remotely from iPhone; ideal fast-iteration smoke-test model on free Colab T4.',
    },
    inferenceOptions: [
      'Fast Colab Free T4 smoke tests (4-bit QLoRA < 7 GB VRAM)',
      'Future 8 GB RAM laptop via Ollama (Q4_K_M ~2.0 GB)',
    ],
    runtimeCompatibility: [
      {
        runtimeId: 'huggingface_colab_qlora',
        compatible: true,
        note: 'Very fast training loop on Colab Free T4 with generous VRAM headroom.',
      },
      {
        runtimeId: 'kaggle_notebook_qlora',
        compatible: true,
        note: 'Ideal for rapid hyperparameter sweeps on Kaggle free weekly GPU quota.',
      },
      {
        runtimeId: 'ollama_local_future',
        compatible: true,
        note: 'Runs comfortably even on CPU-only or 8 GB unified-memory laptops.',
      },
      {
        runtimeId: 'gemini_hosted_dev',
        compatible: false,
        note: 'Open-weight model; not served via Gemini API.',
      },
      {
        runtimeId: 'godx_custom_weights_future',
        compatible: true,
        note: 'Best starter candidate for first end-to-end LoRA pipeline validation before scaling to 7B.',
      },
    ],
    recommendedForCybersecurity: true,
    rationale:
      'Lowest VRAM risk for first Colab Free T4 LoRA smoke runs while keeping Apache-2.0 licensing and native function calling.',
  },
  {
    id: 'gemma-2-9b-it',
    name: 'Gemma-2-9B-it',
    family: 'Gemma',
    huggingFaceId: 'google/gemma-2-9b-it',
    ollamaTag: 'gemma2:9b',
    parameterCountBillions: 9.2,
    parameterLabel: '9.2B',
    licence: 'Gemma-Terms-of-Use',
    licenceUrl: 'https://ai.google.dev/gemma/terms',
    commercialUseAllowed: true,
    commercialConditions:
      'Gemma Terms of Use permit commercial use and fine-tuning subject to Prohibited Use Policy and derivative attribution/terms pass-through; requires Hugging Face licence acceptance.',
    contextLengthTokens: 8_192,
    visionSupport: false,
    toolCallingSupport: 'prompt_engineered',
    hardwareRequirements: {
      fp16TrainingVramGb: 40,
      qlora4BitTrainingVramGb: 13.8,
      gguf4BitInferenceRamGb: 7.5,
      colabFreeT4Fit: true,
      kaggleT4x2Fit: true,
      iphoneLocalExecutionAllowed: false,
      iphoneNote: 'Tight fit on 15 GB Colab T4; requires batch_size=1, seq<=1024, gradient checkpointing.',
    },
    inferenceOptions: [
      'Colab Free T4 / Kaggle P100 (strict 4-bit QLoRA, short sequence length)',
      'Future 16 GB RAM laptop via Ollama (Q4_K_M ~5.5 GB)',
    ],
    runtimeCompatibility: [
      {
        runtimeId: 'huggingface_colab_qlora',
        compatible: true,
        note: 'Fits 15 GB T4 only with 4-bit QLoRA, max_seq_length <= 1024, batch_size=1, and gated HF token.',
      },
      {
        runtimeId: 'kaggle_notebook_qlora',
        compatible: true,
        note: 'More comfortable on Kaggle T4x2 (30 GB combined) with device_map="auto".',
      },
      {
        runtimeId: 'ollama_local_future',
        compatible: true,
        note: 'Supported by Ollama; check Gemma Terms of Use pass-through if redistributing.',
      },
      {
        runtimeId: 'gemini_hosted_dev',
        compatible: false,
        note: 'Open-weight Gemma is separate from hosted Gemini 4 endpoints.',
      },
      {
        runtimeId: 'godx_custom_weights_future',
        compatible: true,
        note: 'High reasoning quality, though shorter 8K context and non-Apache custom terms require review.',
      },
    ],
    recommendedForCybersecurity: false,
    rationale:
      'High instruction quality and strong safety alignment, but tighter 8K context window, gated HF download, and non-Apache custom terms make it secondary to Qwen2.5-7B.',
  },
  {
    id: 'gemma-2-2b-it',
    name: 'Gemma-2-2B-it',
    family: 'Gemma',
    huggingFaceId: 'google/gemma-2-2b-it',
    ollamaTag: 'gemma2:2b',
    parameterCountBillions: 2.6,
    parameterLabel: '2.6B',
    licence: 'Gemma-Terms-of-Use',
    licenceUrl: 'https://ai.google.dev/gemma/terms',
    commercialUseAllowed: true,
    commercialConditions:
      'Gemma Terms of Use permit commercial use with Prohibited Use Policy compliance and terms pass-through.',
    contextLengthTokens: 8_192,
    visionSupport: false,
    toolCallingSupport: 'limited',
    hardwareRequirements: {
      fp16TrainingVramGb: 12,
      qlora4BitTrainingVramGb: 5.0,
      gguf4BitInferenceRamGb: 2.5,
      colabFreeT4Fit: true,
      kaggleT4x2Fit: true,
      iphoneLocalExecutionAllowed: false,
      iphoneNote: 'Never downloaded into browser/iPhone; lightweight external Colab/laptop target.',
    },
    inferenceOptions: [
      'Colab Free T4 (fast 4-bit QLoRA or 16-bit LoRA)',
      'Future lightweight laptop / edge server via Ollama',
    ],
    runtimeCompatibility: [
      {
        runtimeId: 'huggingface_colab_qlora',
        compatible: true,
        note: 'Fast training on Colab T4 with minimal OOM risk (requires HF licence acceptance).',
      },
      {
        runtimeId: 'kaggle_notebook_qlora',
        compatible: true,
        note: 'Supported on Kaggle P100/T4.',
      },
      {
        runtimeId: 'ollama_local_future',
        compatible: true,
        note: 'Very fast local inference on entry-level laptops.',
      },
      {
        runtimeId: 'gemini_hosted_dev',
        compatible: false,
        note: 'Not served through Gemini 4 hosted API.',
      },
      {
        runtimeId: 'godx_custom_weights_future',
        compatible: true,
        note: 'Good edge/IoT companion candidate, limited for deep SOC log reasoning.',
      },
    ],
    recommendedForCybersecurity: false,
    rationale:
      'Ultra-lightweight fallback for rapid pipeline debugging or edge IoT experiments; smaller capacity limits deep CVE/log correlation.',
  },
  {
    id: 'mistral-7b-instruct-v0.3',
    name: 'Mistral-7B-Instruct-v0.3',
    family: 'Mistral',
    huggingFaceId: 'mistralai/Mistral-7B-Instruct-v0.3',
    ollamaTag: 'mistral:7b-instruct-v0.3',
    parameterCountBillions: 7.2,
    parameterLabel: '7.2B',
    licence: 'Apache-2.0',
    licenceUrl: 'https://huggingface.co/mistralai/Mistral-7B-Instruct-v0.3',
    commercialUseAllowed: true,
    commercialConditions:
      'Permissive Apache-2.0 licence. Commercial deployment and custom fine-tunes permitted with notice.',
    contextLengthTokens: 32_768,
    visionSupport: false,
    toolCallingSupport: 'native',
    hardwareRequirements: {
      fp16TrainingVramGb: 30,
      qlora4BitTrainingVramGb: 11.0,
      gguf4BitInferenceRamGb: 5.8,
      colabFreeT4Fit: true,
      kaggleT4x2Fit: true,
      iphoneLocalExecutionAllowed: false,
      iphoneNote: 'Orchestrate training remotely on Colab/Kaggle; deploy later via Ollama on laptop.',
    },
    inferenceOptions: [
      'Colab Free T4 / Kaggle T4x2 (4-bit QLoRA)',
      'Future Laptop Local Execution via Ollama (Q4_K_M ~4.4 GB)',
    ],
    runtimeCompatibility: [
      {
        runtimeId: 'huggingface_colab_qlora',
        compatible: true,
        note: 'Mature PEFT/TRL support; fits 15 GB Colab T4 in 4-bit QLoRA.',
      },
      {
        runtimeId: 'kaggle_notebook_qlora',
        compatible: true,
        note: 'Well-supported across PyTorch + bitsandbytes on Kaggle.',
      },
      {
        runtimeId: 'ollama_local_future',
        compatible: true,
        note: 'First-class Ollama and llama.cpp support.',
      },
      {
        runtimeId: 'gemini_hosted_dev',
        compatible: false,
        note: 'Not hosted on Gemini API.',
      },
      {
        runtimeId: 'godx_custom_weights_future',
        compatible: true,
        note: 'Strong Apache-2.0 alternative to Qwen2.5-7B with mature ecosystem tooling.',
      },
    ],
    recommendedForCybersecurity: true,
    rationale:
      'Proven Apache-2.0 7B backbone with native function calling, clean 32K context, and extensive PEFT/Ollama compatibility.',
  },
  {
    id: 'deepseek-r1-distill-qwen-7b',
    name: 'DeepSeek-R1-Distill-Qwen-7B',
    family: 'DeepSeek',
    huggingFaceId: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-7B',
    ollamaTag: 'deepseek-r1:7b',
    parameterCountBillions: 7.6,
    parameterLabel: '7.6B',
    licence: 'MIT',
    licenceUrl: 'https://huggingface.co/deepseek-ai/DeepSeek-R1-Distill-Qwen-7B/blob/main/LICENSE',
    commercialUseAllowed: true,
    commercialConditions:
      'Permissive MIT licence (derived from Apache-2.0 Qwen2.5-Math-7B). Commercial use, modification, and fine-tuning permitted with licence notice.',
    contextLengthTokens: 131_072,
    visionSupport: false,
    toolCallingSupport: 'prompt_engineered',
    hardwareRequirements: {
      fp16TrainingVramGb: 32,
      qlora4BitTrainingVramGb: 11.8,
      gguf4BitInferenceRamGb: 6.0,
      colabFreeT4Fit: true,
      kaggleT4x2Fit: true,
      iphoneLocalExecutionAllowed: false,
      iphoneNote: 'Run QLoRA on Colab/Kaggle only; chain-of-thought traces require careful token budgeting.',
    },
    inferenceOptions: [
      'Colab Free T4 / Kaggle T4x2 (4-bit QLoRA)',
      'Future Laptop Local Execution via Ollama (`deepseek-r1:7b`)',
    ],
    runtimeCompatibility: [
      {
        runtimeId: 'huggingface_colab_qlora',
        compatible: true,
        note: 'Fits Colab Free T4 in 4-bit QLoRA; note verbose reasoning traces increase token length.',
      },
      {
        runtimeId: 'kaggle_notebook_qlora',
        compatible: true,
        note: 'Supported via Hugging Face Transformers + PEFT + TRL.',
      },
      {
        runtimeId: 'ollama_local_future',
        compatible: true,
        note: 'Supported by Ollama; inspect `<think>` tag handling in client parser.',
      },
      {
        runtimeId: 'gemini_hosted_dev',
        compatible: false,
        note: 'Not served via Gemini API.',
      },
      {
        runtimeId: 'godx_custom_weights_future',
        compatible: true,
        note: 'Strong reasoning candidate for multi-step threat correlation & secure code analysis.',
      },
    ],
    recommendedForCybersecurity: true,
    rationale:
      'MIT-licensed reasoning distill model excelling at step-by-step code review and logical deduction; less strict on native JSON tool-calling than Qwen2.5-Instruct.',
  },
  {
    id: 'qwen2.5-vl-7b-instruct',
    name: 'Qwen2.5-VL-7B-Instruct (Vision Candidate)',
    family: 'Qwen',
    huggingFaceId: 'Qwen/Qwen2.5-VL-7B-Instruct',
    ollamaTag: 'qwen2.5vl:7b',
    parameterCountBillions: 8.3,
    parameterLabel: '8.3B (Vision + Text)',
    licence: 'Apache-2.0',
    licenceUrl: 'https://huggingface.co/Qwen/Qwen2.5-VL-7B-Instruct/blob/main/LICENSE',
    commercialUseAllowed: true,
    commercialConditions:
      'Permissive Apache-2.0 licence. Commercial multimodal fine-tuning and redistribution permitted with notice.',
    contextLengthTokens: 32_768,
    visionSupport: true,
    toolCallingSupport: 'native',
    hardwareRequirements: {
      fp16TrainingVramGb: 38,
      qlora4BitTrainingVramGb: 14.2,
      gguf4BitInferenceRamGb: 7.2,
      colabFreeT4Fit: false,
      kaggleT4x2Fit: true,
      iphoneLocalExecutionAllowed: false,
      iphoneNote: 'Vision encoder + LLM is too tight for single 15 GB Colab T4; target Kaggle T4x2 or future 24 GB GPU.',
    },
    inferenceOptions: [
      'Kaggle T4x2 (30 GB combined) for multimodal QLoRA experiments',
      'Future 16 GB+ Laptop via Ollama (`qwen2.5vl:7b`)',
    ],
    runtimeCompatibility: [
      {
        runtimeId: 'huggingface_colab_qlora',
        compatible: false,
        note: 'Vision projector + image tokens frequently OOM on a single 15 GB Colab Free T4.',
      },
      {
        runtimeId: 'kaggle_notebook_qlora',
        compatible: true,
        note: 'Supported on Kaggle T4x2 with image resolution cap and 4-bit quantization.',
      },
      {
        runtimeId: 'ollama_local_future',
        compatible: true,
        note: 'Supported in recent Ollama releases for local vision + text inference.',
      },
      {
        runtimeId: 'gemini_hosted_dev',
        compatible: false,
        note: 'Separate from hosted Gemini multimodal endpoints.',
      },
      {
        runtimeId: 'godx_custom_weights_future',
        compatible: true,
        note: 'Long-term multimodal roadmap candidate to unify GOD-X VisionBench & Robotics vision.',
      },
    ],
    recommendedForCybersecurity: false,
    rationale:
      'Apache-2.0 vision-language base for future GOD-X multimodal milestones; explicitly flagged incompatible with single 15 GB Colab T4.',
  },
];

export const GODX_MODEL_VERSIONS: ReadonlyArray<ModelVersionMilestone> = [
  {
    version: 'v0.1',
    title: 'Initial Base Model Integration & Foundation Architecture',
    status: 'in_progress',
    customWeightsProduced: false,
    summary:
      'Three-layer architecture, open-weight model catalogue, runtime provider abstraction, Data Factory with secret/licence validation, Colab QLoRA notebook template, held-out eval suite, and iPhone-first MY LLM dashboard.',
    requiredDeliverables: [
      { label: 'Three-layer Platform / LLM / Runtime separation', completed: true },
      { label: 'Open-weight candidate catalogue with licence & VRAM matrix', completed: true },
      { label: 'Dataset Factory (JSONL/JSON/CSV/MD, validation, dedup, splits)', completed: true },
      { label: 'Executable Colab/Kaggle QLoRA notebook template (unexecuted)', completed: true },
      { label: 'Independent held-out evaluation pipeline (zero fabricated scores)', completed: true },
      { label: 'Authenticated live provider baseline run recorded by operator', completed: false },
    ],
  },
  {
    version: 'v0.2',
    title: 'Curated Cybersecurity Dataset Release',
    status: 'locked_pending',
    customWeightsProduced: false,
    summary:
      'Expand the 24-record foundation seed into a multi-thousand-record, licence-audited cybersecurity & defensive SOC dataset across all 12 domains with verified held-out splits.',
    requiredDeliverables: [
      { label: '>= 1,000 deduplicated, licence-verified cybersecurity training examples', completed: false },
      { label: 'Zero secret/PII audit certification across all dataset shards', completed: false },
      { label: 'Frozen held-out test set (>= 200 items across 10 eval dimensions)', completed: false },
    ],
  },
  {
    version: 'v0.3',
    title: 'First External LoRA / QLoRA Fine-Tuning',
    status: 'locked_pending',
    customWeightsProduced: false,
    summary:
      'Execute QLoRA fine-tuning of Qwen2.5-3B/7B-Instruct on free Google Colab T4 or Kaggle GPU notebooks using Transformers + PEFT + TRL, producing real LoRA adapter weights.',
    requiredDeliverables: [
      { label: 'Completed external Colab/Kaggle QLoRA training run with logged loss curve', completed: false },
      { label: 'Saved PEFT adapter checkpoint & SHA-256 artifact manifest', completed: false },
      { label: 'Optional GGUF export tested on Ollama', completed: false },
    ],
  },
  {
    version: 'v0.4',
    title: 'Independent Evaluation & Iterative Improvement',
    status: 'locked_pending',
    customWeightsProduced: false,
    summary:
      'Benchmark fine-tuned GOD-X v0.3 adapter against the unmodified base model and hosted providers on the frozen held-out suite, verifying improvements in cybersecurity accuracy, coding, and refusal safety.',
    requiredDeliverables: [
      { label: 'Side-by-side held-out eval: Base vs. Fine-tuned GOD-X v0.3', completed: false },
      { label: 'Hallucination rate & safety refusal regression verification', completed: false },
      { label: 'Error analysis driving v0.4 dataset curation', completed: false },
    ],
  },
  {
    version: 'v1.0',
    title: 'Verified Custom GOD-X LLM Release',
    status: 'locked_pending',
    customWeightsProduced: false,
    summary:
      'Production-verified custom GOD-X weights with reproducible training provenance, published model card, Ollama Modelfile, and full GOD-X Intelligence Platform runtime integration.',
    requiredDeliverables: [
      { label: 'Verified custom weights passing all 10 evaluation gates', completed: false },
      { label: 'Complete licence compliance & model card published', completed: false },
      { label: 'Live inference running on GOD-X Model Runtime (Ollama / self-hosted)', completed: false },
    ],
  },
];

export function getModelCandidateById(modelId: string): OpenWeightModelCandidate | undefined {
  return OPEN_WEIGHT_MODEL_CATALOGUE.find((m) => m.id === modelId);
}

export function checkModelRuntimeCompatibility(
  modelId: string,
  runtimeId: OpenWeightModelCandidate['runtimeCompatibility'][number]['runtimeId']
): { compatible: boolean; note: string; modelFound: boolean } {
  const model = getModelCandidateById(modelId);
  if (!model) {
    return {
      compatible: false,
      note: `Unknown model candidate "${modelId}". Select a verified model from the GOD-X catalogue.`,
      modelFound: false,
    };
  }
  const entry = model.runtimeCompatibility.find((c) => c.runtimeId === runtimeId);
  if (!entry) {
    return {
      compatible: false,
      note: `No compatibility record exists for ${model.name} on runtime "${runtimeId}".`,
      modelFound: true,
    };
  }
  return {
    compatible: entry.compatible,
    note: entry.note,
    modelFound: true,
  };
}

export interface LiveVersionGateInput {
  auditedUniqueCount?: number;
  approvedUniqueCount: number;
  pendingReviewCount?: number;
  humanReviewedCount?: number;
  targetCount: number;
  qualityChecksPassed: boolean;
  licenceMetadataVerified: boolean;
  notebookExecutedInSupportedEnv: boolean;
  realBaseVsFinetunedEvalExists?: boolean;
  customWeightsProduced?: boolean;
}

/**
 * Dynamically evaluates GOD-X LLM version milestones.
 * Strictly enforces the 4 release gates for v0.2:
 *   1. Dataset reaches 1,000 audited unique records (with quality & SPDX licence verification)
 *   2. Human review requirements are satisfied (operator reviewed + 0 unresolved pending_review)
 *   3. The QLoRA training notebook runs cleanly on a supported GPU environment (Colab/Kaggle)
 *   4. Real base vs. fine-tuned held-out evaluation results exist
 */
export function computeLiveModelVersions(input: LiveVersionGateInput): ModelVersionMilestone[] {
  const auditedCount = input.auditedUniqueCount ?? input.approvedUniqueCount;
  const pendingCount = input.pendingReviewCount ?? 0;
  const reviewedCount = input.humanReviewedCount ?? 0;

  const datasetTargetMet =
    auditedCount >= input.targetCount &&
    input.qualityChecksPassed &&
    input.licenceMetadataVerified;
  const humanReviewSatisfied = reviewedCount > 0 && pendingCount === 0 && input.qualityChecksPassed;
  const gpuNotebookExecuted = Boolean(input.notebookExecutedInSupportedEnv);
  const realEvalExists = Boolean(input.realBaseVsFinetunedEvalExists);

  const v02Ready =
    datasetTargetMet && humanReviewSatisfied && gpuNotebookExecuted && realEvalExists;

  return GODX_MODEL_VERSIONS.map((milestone) => {
    if (milestone.version === 'v0.1') {
      return {
        ...milestone,
        status: 'ready',
        requiredDeliverables: milestone.requiredDeliverables.map((d, idx) =>
          idx < 5 ? { ...d, completed: true } : d
        ),
      };
    }
    if (milestone.version === 'v0.2') {
      return {
        ...milestone,
        title: '1,000-Record Corpus, Human Review & Qwen2.5-3B Training Readiness',
        status: v02Ready ? 'ready' : 'in_progress',
        customWeightsProduced: false,
        summary: `Curated defensive corpus (${auditedCount}/${input.targetCount} audited unique records; ${reviewedCount} operator-reviewed, ${pendingCount} pending review) with Qwen2.5-3B QLoRA reproducibility prepared. Remains In Preparation until all 4 release gates pass.`,
        requiredDeliverables: [
          {
            label: `Dataset reaches ${input.targetCount} audited unique records (${auditedCount} / ${input.targetCount}; quality & SPDX licences verified)`,
            completed: datasetTargetMet,
          },
          {
            label: `Human review requirements satisfied (${reviewedCount} operator-reviewed · ${pendingCount} pending review)`,
            completed: humanReviewSatisfied,
          },
          {
            label: 'QLoRA training notebook ran cleanly on a supported GPU environment (Colab T4 / Kaggle)',
            completed: gpuNotebookExecuted,
          },
          {
            label: 'Real base vs. fine-tuned held-out evaluation results exist',
            completed: realEvalExists,
          },
        ],
      };
    }
    return {
      ...milestone,
      customWeightsProduced: Boolean(input.customWeightsProduced && milestone.version === 'v0.3'),
    };
  });
}
