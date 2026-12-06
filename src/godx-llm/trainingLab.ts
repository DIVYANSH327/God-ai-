import { getModelCandidateById } from './modelCatalogue.ts';
import type {
  DatasetQualityAuditReport,
  DatasetRecord,
  TrainingConfig,
  TrainingConfigValidation,
  TrainingEnvironment,
  TrainingReadinessCheck,
  TrainingReadinessReport,
} from './types.ts';

export const V02_QLORA_NOTEBOOK_PATH = 'notebooks/godx_llm_v02_qwen25_3b_qlora_colab.ipynb';

export const TRAINING_ENVIRONMENT_SPECS: Record<
  TrainingEnvironment,
  {
    label: string;
    vramLimitGb: number;
    costModel: string;
    quotaCaveat: string;
    autoLaunchAllowed: false;
  }
> = {
  google_colab_free_t4: {
    label: 'Google Colab Free (NVIDIA T4 · 15 GB VRAM)',
    vramLimitGb: 15,
    costModel: 'Free tier (manual browser launch)',
    quotaCaveat:
      'Free GPU access is opportunistic with idle disconnects and dynamic daily quotas—not guaranteed availability.',
    autoLaunchAllowed: false,
  },
  kaggle_free_t4x2: {
    label: 'Kaggle Free Notebooks (2× T4 / P100 · 16–30 GB VRAM)',
    vramLimitGb: 16,
    costModel: 'Free tier (manual notebook run)',
    quotaCaveat:
      'Requires phone-verified Kaggle account; free weekly GPU hours are capped and subject to platform policy.',
    autoLaunchAllowed: false,
  },
  future_local_gpu: {
    label: 'Future Laptop / Local GPU (16–24 GB VRAM)',
    vramLimitGb: 24,
    costModel: 'Zero cloud cost on personal hardware',
    quotaCaveat: 'Planned for future laptop hardware; currently offline.',
    autoLaunchAllowed: false,
  },
};

export function createDefaultTrainingConfig(baseModelId = 'qwen2.5-3b-instruct'): TrainingConfig {
  const is3B = baseModelId === 'qwen2.5-3b-instruct';
  return {
    runName: is3B ? 'godx-llm-v02-qwen25-3b-qlora' : 'godx-llm-v03-cyber-qlora-draft',
    baseModelId,
    datasetVersion: '0.2.0-draft',
    method: 'qlora_4bit',
    environment: 'google_colab_free_t4',
    quantizationBits: 4,
    loraR: 16,
    loraAlpha: 32,
    loraDropout: 0.05,
    targetModules: ['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'],
    learningRate: 2e-4,
    epochs: 3,
    perDeviceBatchSize: is3B ? 2 : 1,
    gradientAccumulationSteps: is3B ? 4 : 8,
    maxSeqLength: 1024,
    warmupRatio: 0.05,
    gradientCheckpointing: true,
    outputDir: is3B
      ? './outputs/godx-llm-v02-qwen25-3b-lora'
      : './outputs/godx-llm-lora-adapter',
  };
}

export function estimateTrainingVramGb(config: TrainingConfig): number {
  const model = getModelCandidateById(config.baseModelId);
  const paramsB = model?.parameterCountBillions ?? 7.0;

  // Practical VRAM model: weights + optimizer/LoRA states + activations + CUDA context
  const bytesPerParam =
    config.method === 'qlora_4bit' || config.quantizationBits === 4
      ? 0.65
      : config.quantizationBits === 8
        ? 1.25
        : 2.2;

  const weightMem = paramsB * bytesPerParam;
  const loraOverhead = (config.loraR / 16) * (paramsB * 0.14);
  const seqFactor = config.maxSeqLength / 1024;
  const activationMem =
    config.perDeviceBatchSize *
    seqFactor *
    (config.gradientCheckpointing ? 1.35 : 3.6) *
    (model?.visionSupport ? 1.65 : 1.0);
  const cudaContextOverhead = 1.6;

  return Number((weightMem + loraOverhead + activationMem + cudaContextOverhead).toFixed(1));
}

export function estimateDatasetTokenStats(
  records: ReadonlyArray<DatasetRecord>,
  maxSeqLength: number
): TrainingReadinessReport['tokenStats'] {
  if (records.length === 0) {
    return {
      evaluatedRecords: 0,
      avgEstimatedTokens: 0,
      maxEstimatedTokens: 0,
      exceedingSeqLimitCount: 0,
    };
  }

  const chatTemplateOverheadTokens = 48; // System prompt + ChatML role tags
  let totalTokens = 0;
  let maxTokens = 0;
  let exceedingSeqLimitCount = 0;

  for (const rec of records) {
    const charCount =
      (rec.instruction?.length ?? 0) + (rec.input?.length ?? 0) + (rec.output?.length ?? 0);
    const estTokens = Math.ceil(charCount / 3.8) + chatTemplateOverheadTokens;
    totalTokens += estTokens;
    if (estTokens > maxTokens) maxTokens = estTokens;
    if (estTokens > maxSeqLength) exceedingSeqLimitCount += 1;
  }

  return {
    evaluatedRecords: records.length,
    avgEstimatedTokens: Math.round(totalTokens / records.length),
    maxEstimatedTokens: maxTokens,
    exceedingSeqLimitCount,
  };
}

export function validateTrainingConfig(config: TrainingConfig): TrainingConfigValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  const model = getModelCandidateById(config.baseModelId);
  const envSpec = TRAINING_ENVIRONMENT_SPECS[config.environment];

  if (!model) {
    errors.push(`Unknown base model "${config.baseModelId}". Choose a verified catalogue candidate.`);
  }
  if (!config.runName.trim() || !/^[a-zA-Z0-9._-]{3,64}$/.test(config.runName.trim())) {
    errors.push('Run name must be 3–64 characters using only letters, digits, dots, underscores, or hyphens.');
  }
  if (config.method === 'full_finetune_blocked') {
    errors.push('Full parameter fine-tuning is blocked on free-tier GPUs. Use 4-bit QLoRA (PEFT + TRL).');
  }
  if (config.method === 'qlora_4bit' && config.quantizationBits !== 4) {
    errors.push('QLoRA 4-bit method requires quantizationBits = 4.');
  }
  if (config.loraR < 4 || config.loraR > 64 || (config.loraR & (config.loraR - 1)) !== 0) {
    errors.push('LoRA rank (r) must be a power of 2 between 4 and 64 (e.g., 8, 16, 32).');
  }
  if (config.loraAlpha < config.loraR || config.loraAlpha > config.loraR * 4) {
    warnings.push('Typical LoRA alpha is 1x–2x LoRA rank r (e.g., r=16, alpha=32).');
  }
  if (config.loraDropout < 0 || config.loraDropout > 0.3) {
    errors.push('LoRA dropout must be between 0.0 and 0.3.');
  }
  if (config.learningRate < 1e-6 || config.learningRate > 2e-3) {
    errors.push('Learning rate must be between 1e-6 and 2e-3 (recommended 1e-4 to 2e-4 for QLoRA).');
  }
  if (config.epochs < 1 || config.epochs > 10) {
    errors.push('Epochs must be between 1 and 10.');
  }
  if (config.perDeviceBatchSize < 1 || config.perDeviceBatchSize > 8) {
    errors.push('Per-device batch size must be between 1 and 8.');
  }
  if (config.gradientAccumulationSteps < 1 || config.gradientAccumulationSteps > 64) {
    errors.push('Gradient accumulation steps must be between 1 and 64.');
  }
  if (config.maxSeqLength < 256 || config.maxSeqLength > 8192) {
    errors.push('Max sequence length must be between 256 and 8,192 tokens.');
  }
  if (!config.targetModules || config.targetModules.length === 0) {
    errors.push('Select at least one LoRA target projection module (e.g., q_proj, v_proj).');
  }

  const estimatedVramGb = estimateTrainingVramGb(config);
  const targetVramLimitGb = envSpec.vramLimitGb;
  const fitsTargetHardware = estimatedVramGb <= targetVramLimitGb;

  if (!fitsTargetHardware) {
    errors.push(
      `Estimated VRAM (${estimatedVramGb} GB) exceeds ${envSpec.label} limit (${targetVramLimitGb} GB). Switch to 4-bit QLoRA, enable gradient checkpointing, or lower max_seq_length / batch size.`
    );
  } else if (estimatedVramGb > targetVramLimitGb * 0.88) {
    warnings.push(
      `Tight VRAM headroom (${estimatedVramGb} GB / ${targetVramLimitGb} GB). Consider max_seq_length <= 1024 or Qwen2.5-3B-Instruct for your first Colab T4 run.`
    );
  }

  if (model && model.visionSupport && config.environment === 'google_colab_free_t4') {
    errors.push(
      `${model.name} is a multimodal vision model and exceeds single 15 GB Colab Free T4 stability. Target Kaggle T4x2 or a 24 GB GPU.`
    );
  }

  if (!config.gradientCheckpointing && (model?.parameterCountBillions ?? 7) >= 7) {
    warnings.push('Enable gradient checkpointing for 7B+ models on free 15–16 GB GPUs to prevent OOM.');
  }

  if (config.datasetVersion === '0.1.0-seed') {
    warnings.push(
      '0.1.0-seed contains 24 foundation examples—suitable for validating the notebook pipeline, not producing production weights.'
    );
  } else if (config.datasetVersion === '0.2.0-draft') {
    warnings.push(
      '0.2.0-draft is an in-preparation expansion (not yet at the 1,000-record verified target). Suitable for manual Qwen2.5-3B Colab readiness testing; expand to >= 1,000 audited records before promoting v0.2.'
    );
  }

  return {
    valid: errors.length === 0,
    estimatedVramGb,
    targetVramLimitGb,
    fitsTargetHardware,
    errors,
    warnings,
  };
}

/**
 * 9-point GOD-X v0.2 Training Readiness Auditor covering every checklist dimension:
 * Model Licence, Dataset Format, Tokenization, GPU Memory, Quantization Compatibility,
 * Training Configuration, Checkpoint Saving, Validation Loss, and Export Format.
 */
export function evaluateTrainingReadiness(
  config: TrainingConfig,
  records: ReadonlyArray<DatasetRecord>,
  auditReport: DatasetQualityAuditReport
): TrainingReadinessReport {
  const model = getModelCandidateById(config.baseModelId);
  const configValidation = validateTrainingConfig(config);
  const tokenStats = estimateDatasetTokenStats(records, config.maxSeqLength);

  const checks: TrainingReadinessCheck[] = [
    {
      category: 'model_licence',
      label: 'Model Licence & Commercial Terms',
      status: model && model.commercialUseAllowed && model.licence === 'Apache-2.0'
        ? 'pass'
        : model && model.commercialUseAllowed
          ? 'warning'
          : 'fail',
      detail: model
        ? `${model.name} (${model.huggingFaceId}) — ${model.licence}. ${model.commercialConditions}`
        : `Model "${config.baseModelId}" not found in verified catalogue.`,
    },
    {
      category: 'dataset_format',
      label: 'Dataset Format & Quality Isolation',
      status:
        auditReport.qualityChecksPassed && auditReport.splitCounts.train > 0
          ? auditReport.targetAchieved
            ? 'pass'
            : 'warning'
          : 'fail',
      detail: auditReport.qualityChecksPassed
        ? `ChatML messages + instruction/input/output JSONL ready (${auditReport.approvedCount}/${auditReport.targetRecordCount} audited; 0 leaks, 0 secrets). ${
            auditReport.targetAchieved
              ? '1,000-record v0.2 target verified.'
              : 'Smoke-test ready, but 1,000-record v0.2 target not yet achieved.'
          }`
        : `Dataset audit failed (${auditReport.rejectedCount} rejected, ${auditReport.duplicateCount} duplicates, ${auditReport.heldOutLeakageCount} held-out leaks).`,
    },
    {
      category: 'tokenization',
      label: 'Tokenization & Chat Template Fit',
      status:
        tokenStats.evaluatedRecords === 0
          ? 'fail'
          : tokenStats.exceedingSeqLimitCount === 0
            ? 'pass'
            : 'warning',
      detail: `Avg ~${tokenStats.avgEstimatedTokens} tokens, max ~${tokenStats.maxEstimatedTokens} tokens vs max_seq_length=${config.maxSeqLength} (${tokenStats.exceedingSeqLimitCount} truncated). Uses tokenizer.apply_chat_template() with EOS pad fallback.`,
    },
    {
      category: 'gpu_memory',
      label: 'GPU Memory (VRAM Headroom)',
      status: !configValidation.fitsTargetHardware
        ? 'fail'
        : configValidation.estimatedVramGb <= configValidation.targetVramLimitGb * 0.75
          ? 'pass'
          : 'warning',
      detail: `Estimated ${configValidation.estimatedVramGb} GB / ${configValidation.targetVramLimitGb} GB on ${TRAINING_ENVIRONMENT_SPECS[config.environment].label}.`,
    },
    {
      category: 'quantization',
      label: 'Quantization Compatibility (T4 NF4 / FP16)',
      status:
        config.method === 'qlora_4bit' && config.quantizationBits === 4
          ? 'pass'
          : config.method === 'full_finetune_blocked'
            ? 'fail'
            : 'warning',
      detail:
        config.method === 'qlora_4bit'
          ? 'bitsandbytes 4-bit NF4 + double quantization with fp16 compute dtype (auto-detects Turing T4 sm_75 vs Ampere+ bf16 safely).'
          : 'Non-4bit quantization significantly increases VRAM usage and OOM risk on free 15 GB Colab T4.',
    },
    {
      category: 'training_config',
      label: 'Training Configuration & Hyperparameters',
      status: configValidation.valid ? 'pass' : 'fail',
      detail: configValidation.valid
        ? `Reproducible seed=42/data_seed=42, LoRA r=${config.loraR}, alpha=${config.loraAlpha}, dropout=${config.loraDropout}, eff_batch=${config.perDeviceBatchSize * config.gradientAccumulationSteps}, lr=${config.learningRate}, epochs=${config.epochs}, paged_adamw_8bit, cosine warmup.`
        : configValidation.errors.join(' '),
    },
    {
      category: 'checkpoint_saving',
      label: 'Checkpoint Saving & Resume Safety',
      status: 'pass',
      detail: `save_strategy="epoch", save_total_limit=3, automatic get_last_checkpoint() resume_from_checkpoint, load_best_model_at_end=True, optional Google Drive mount/sync, and SHA-256 adapter manifest (${config.outputDir}).`,
    },
    {
      category: 'validation_loss',
      label: 'Validation Loss, Perplexity & History Log',
      status: auditReport.splitCounts.validation >= 2 ? 'pass' : 'fail',
      detail:
        auditReport.splitCounts.validation >= 2
          ? `eval_strategy="epoch" over ${auditReport.splitCounts.validation} isolated validation rows with metric_for_best_model="eval_loss", exp(eval_loss) validation perplexity, and training_history.json export.`
          : 'Validation split is too small to compute meaningful eval_loss.',
    },
    {
      category: 'export_format',
      label: 'Export Format (Safetensors / FP16 Merge / GGUF / Ollama)',
      status: 'pass',
      detail: `Exports PEFT adapter_model.safetensors + adapter_config.json + tokenizer + SHA-256 manifest, optional FP16 merge_and_unload(), llama.cpp GGUF Q4_K_M conversion, and Ollama Modelfile (${model?.ollamaTag ?? 'qwen2.5:3b-instruct'}).`,
    },
  ];

  const hasFailure = checks.some((c) => c.status === 'fail');

  return {
    targetModelId: config.baseModelId,
    targetModelName: model?.name ?? config.baseModelId,
    huggingFaceId: model?.huggingFaceId ?? 'Qwen/Qwen2.5-3B-Instruct',
    datasetVersion: config.datasetVersion,
    notebookPath: V02_QLORA_NOTEBOOK_PATH,
    overallReadyForManualColabRun: !hasFailure,
    autoLaunchDisabled: true,
    estimatedVramGb: configValidation.estimatedVramGb,
    targetVramLimitGb: configValidation.targetVramLimitGb,
    tokenStats,
    checks,
  };
}

export function generateTrainingPythonScript(config: TrainingConfig): string {
  const model = getModelCandidateById(config.baseModelId);
  const hfModelId = model?.huggingFaceId ?? 'Qwen/Qwen2.5-3B-Instruct';
  const modelLicence = model?.licence ?? 'Apache-2.0';
  const targetModulesList = JSON.stringify(config.targetModules);

  return `#!/usr/bin/env python3
"""
GOD-X LLM v0.2 — External QLoRA Fine-Tuning Script (Manual Execution Only)

Target Base Model: ${hfModelId} (${modelLicence})
IMPORTANT:
- Run this script ONLY in Google Colab Free GPU (NVIDIA T4 15 GB), Kaggle Notebooks, or your own GPU machine.
- NEVER run large model training inside a browser or on an iPhone.
- NEVER enable paid GPU billing automatically.
- Export godx_train.jsonl and godx_val.jsonl from GOD-X Data Factory (keep godx_test.jsonl strictly held-out).
"""

import hashlib
import inspect
import json
import math
import os
import random
from pathlib import Path
import numpy as np
import torch
from datasets import load_dataset
from transformers import (
    AutoModelForCausalLM,
    AutoTokenizer,
    BitsAndBytesConfig,
    TrainingArguments,
    set_seed,
)
from peft import LoraConfig, prepare_model_for_kbit_training
from trl import SFTTrainer

try:
    from transformers.trainer_utils import get_last_checkpoint
except ImportError:
    get_last_checkpoint = None

try:
    from trl import SFTConfig
except ImportError:
    SFTConfig = None

SEED = 42
RUN_NAME = ${JSON.stringify(config.runName)}
BASE_MODEL_ID = ${JSON.stringify(hfModelId)}
EXPECTED_MODEL_LICENCE = ${JSON.stringify(modelLicence)}
DATASET_VERSION = ${JSON.stringify(config.datasetVersion)}
TRAIN_FILE = os.environ.get("GODX_TRAIN_JSONL", "godx_train.jsonl")
VAL_FILE = os.environ.get("GODX_VAL_JSONL", "godx_val.jsonl")
TEST_FILE = os.environ.get("GODX_TEST_JSONL", "godx_test.jsonl")
OUTPUT_DIR = os.environ.get("GODX_OUTPUT_DIR", ${JSON.stringify(config.outputDir)})
MAX_SEQ_LENGTH = ${config.maxSeqLength}


def configure_reproducibility(seed: int = SEED) -> None:
    random.seed(seed)
    np.random.seed(seed)
    set_seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_gpu() -> dict:
    if not torch.cuda.is_available():
        raise RuntimeError(
            "No CUDA GPU detected. In Google Colab go to Runtime -> Change runtime type -> T4 GPU (Free)."
        )
    name = torch.cuda.get_device_name(0)
    props = torch.cuda.get_device_properties(0)
    vram_gb = round(props.total_memory / (1024 ** 3), 2)
    major, minor = torch.cuda.get_device_capability(0)
    use_bf16 = major >= 8  # T4 is Turing sm_75 -> must use fp16, not bf16
    print(f"[GOD-X] Active GPU: {name} | VRAM: {vram_gb} GB | Compute: sm_{major}{minor} | bf16={use_bf16}")
    return {"gpu_name": name, "vram_gb": vram_gb, "compute": f"sm_{major}{minor}", "use_bf16": use_bf16}


def verify_split_isolation(train_path: Path, val_path: Path, test_path: Path) -> dict:
    def load_ids_and_prompts(p: Path):
        ids, prompts = set(), set()
        if not p.exists():
            return ids, prompts
        for line in p.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            if obj.get("id"):
                ids.add(str(obj["id"]))
            if obj.get("instruction"):
                prompts.add(str(obj["instruction"]).strip().lower())
        return ids, prompts

    tr_ids, tr_p = load_ids_and_prompts(train_path)
    va_ids, va_p = load_ids_and_prompts(val_path)
    te_ids, te_p = load_ids_and_prompts(test_path)

    overlap_tv = len(tr_ids & va_ids) + len(tr_p & va_p)
    overlap_tt = len(tr_ids & te_ids) + len(tr_p & te_p)
    if overlap_tv > 0 or overlap_tt > 0:
        raise ValueError(
            f"Split leakage detected! train∩val={overlap_tv}, train∩test={overlap_tt}. Re-export clean splits."
        )
    return {"train_count": len(tr_ids), "val_count": len(va_ids), "test_count": len(te_ids), "overlap": 0}


def main() -> None:
    configure_reproducibility(SEED)
    gpu_info = verify_gpu()
    train_path = Path(TRAIN_FILE)
    val_path = Path(VAL_FILE)
    test_path = Path(TEST_FILE)

    if not train_path.exists():
        raise FileNotFoundError(
            f"Training JSONL not found at {TRAIN_FILE}. Export godx_train.jsonl from GOD-X Data Factory."
        )

    split_audit = verify_split_isolation(train_path, val_path, test_path)
    print(f"[GOD-X] Split isolation verified: {split_audit}")

    data_files = {"train": str(train_path)}
    if val_path.exists():
        data_files["validation"] = str(val_path)

    dataset = load_dataset("json", data_files=data_files)
    print(f"[GOD-X] Loaded dataset splits: {dataset}")

    compute_dtype = torch.bfloat16 if gpu_info["use_bf16"] else torch.float16
    bnb_config = BitsAndBytesConfig(
        load_in_4bit=${config.quantizationBits === 4 ? 'True' : 'False'},
        bnb_4bit_quant_type="nf4",
        bnb_4bit_use_double_quant=True,
        bnb_4bit_compute_dtype=compute_dtype,
    )

    tokenizer = AutoTokenizer.from_pretrained(BASE_MODEL_ID, trust_remote_code=False)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    tokenizer.padding_side = "right"

    def format_example(example):
        if example.get("messages"):
            return tokenizer.apply_chat_template(
                example["messages"], tokenize=False, add_generation_prompt=False
            )
        user_prompt = example["instruction"]
        if example.get("input"):
            user_prompt += f"\\n\\nContext:\\n{example['input']}"
        messages = [
            {"role": "system", "content": "You are GOD-X, a defensive cybersecurity and general intelligence assistant."},
            {"role": "user", "content": user_prompt},
            {"role": "assistant", "content": example["output"]},
        ]
        return tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=False)

    # Token length verification before loading full GPU weights
    lengths = [len(tokenizer.encode(format_example(ex))) for ex in dataset["train"]]
    over_limit = sum(1 for n in lengths if n > MAX_SEQ_LENGTH)
    print(
        f"[GOD-X] Tokenization check: n={len(lengths)}, avg={sum(lengths)//max(1,len(lengths))}, "
        f"max={max(lengths, default=0)}, over_{MAX_SEQ_LENGTH}={over_limit}"
    )

    model = AutoModelForCausalLM.from_pretrained(
        BASE_MODEL_ID,
        quantization_config=bnb_config if ${config.quantizationBits === 4 ? 'True' : 'False'} else None,
        device_map="auto",
        torch_dtype=compute_dtype,
        trust_remote_code=False,
    )
    model.config.use_cache = False
    model = prepare_model_for_kbit_training(
        model, use_gradient_checkpointing=${config.gradientCheckpointing ? 'True' : 'False'}
    )

    peft_config = LoraConfig(
        r=${config.loraR},
        lora_alpha=${config.loraAlpha},
        lora_dropout=${config.loraDropout},
        bias="none",
        task_type="CAUSAL_LM",
        target_modules=${targetModulesList},
    )

    has_val = "validation" in dataset and len(dataset["validation"]) > 0
    common_args = dict(
        output_dir=OUTPUT_DIR,
        run_name=RUN_NAME,
        seed=SEED,
        data_seed=SEED,
        num_train_epochs=${config.epochs},
        per_device_train_batch_size=${config.perDeviceBatchSize},
        per_device_eval_batch_size=1,
        gradient_accumulation_steps=${config.gradientAccumulationSteps},
        learning_rate=${config.learningRate},
        warmup_ratio=${config.warmupRatio},
        lr_scheduler_type="cosine",
        logging_steps=5,
        save_strategy="epoch",
        save_total_limit=3,
        eval_strategy="epoch" if has_val else "no",
        load_best_model_at_end=has_val,
        metric_for_best_model="eval_loss" if has_val else None,
        greater_is_better=False if has_val else None,
        fp16=not gpu_info["use_bf16"],
        bf16=gpu_info["use_bf16"],
        optim="paged_adamw_8bit",
        gradient_checkpointing=${config.gradientCheckpointing ? 'True' : 'False'},
        report_to="none",
    )

    if SFTConfig is not None:
        sig = inspect.signature(SFTConfig.__init__)
        if "max_length" in sig.parameters:
            common_args["max_length"] = MAX_SEQ_LENGTH
        elif "max_seq_length" in sig.parameters:
            common_args["max_seq_length"] = MAX_SEQ_LENGTH
        training_args = SFTConfig(**common_args)
    else:
        training_args = TrainingArguments(**common_args)

    trainer = SFTTrainer(
        model=model,
        args=training_args,
        train_dataset=dataset["train"],
        eval_dataset=dataset["validation"] if has_val else None,
        peft_config=peft_config,
        processing_class=tokenizer,
        formatting_func=format_example,
    )

    last_checkpoint = None
    out_path = Path(OUTPUT_DIR)
    if get_last_checkpoint is not None and out_path.exists():
        last_checkpoint = get_last_checkpoint(str(out_path))
        if last_checkpoint:
            print(f"[GOD-X] Resuming training from checkpoint: {last_checkpoint}")

    train_result = trainer.train(resume_from_checkpoint=last_checkpoint)
    eval_metrics = trainer.evaluate() if has_val else {}
    val_loss = float(eval_metrics["eval_loss"]) if "eval_loss" in eval_metrics else None
    val_perplexity = round(math.exp(min(20.0, val_loss)), 4) if val_loss is not None else None

    out_path.mkdir(parents=True, exist_ok=True)
    trainer.save_model(OUTPUT_DIR)
    tokenizer.save_pretrained(OUTPUT_DIR)

    (out_path / "training_history.json").write_text(
        json.dumps(
            {
                "run_name": RUN_NAME,
                "seed": SEED,
                "validation_loss": val_loss,
                "validation_perplexity": val_perplexity,
                "log_history": trainer.state.log_history,
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    adapter_file = out_path / "adapter_model.safetensors"
    manifest = {
        "run_name": RUN_NAME,
        "base_model": BASE_MODEL_ID,
        "base_model_licence": EXPECTED_MODEL_LICENCE,
        "dataset_version": DATASET_VERSION,
        "reproducibility": {
            "seed": SEED,
            "data_seed": SEED,
            "resumed_from_checkpoint": last_checkpoint,
            "save_strategy": "epoch",
            "save_total_limit": 3,
        },
        "dataset_hashes": {
            "train_sha256": sha256_file(train_path),
            "val_sha256": sha256_file(val_path) if val_path.exists() else None,
        },
        "gpu": gpu_info,
        "split_audit": split_audit,
        "training_loss": float(train_result.training_loss),
        "validation_loss": val_loss,
        "validation_perplexity": val_perplexity,
        "log_history": trainer.state.log_history,
        "adapter_path": OUTPUT_DIR,
        "adapter_safetensors_sha256": sha256_file(adapter_file) if adapter_file.exists() else None,
        "honesty_note": "Evaluate base vs. fine-tuned adapter on the frozen GOD-X held-out suite before promoting.",
    }
    (out_path / "godx_training_manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )
    print("[GOD-X] Adapter, training_history.json & manifest saved successfully:")
    print(json.dumps({k: v for k, v in manifest.items() if k != "log_history"}, indent=2))


if __name__ == "__main__":
    main()
`;
}

export function generateColabNotebookObject(config: TrainingConfig): Record<string, unknown> {
  const model = getModelCandidateById(config.baseModelId);
  const hfModelId = model?.huggingFaceId ?? 'Qwen/Qwen2.5-3B-Instruct';
  const modelLicence = model?.licence ?? 'Apache-2.0';
  const ollamaTag = model?.ollamaTag ?? 'qwen2.5:3b-instruct';
  const pythonScript = generateTrainingPythonScript(config);

  const toLines = (text: string): string[] =>
    text.split('\n').map((line, i, arr) => (i < arr.length - 1 ? `${line}\n` : line));

  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        display_name: 'Python 3',
        language: 'python',
        name: 'python3',
      },
      language_info: {
        name: 'python',
        version: '3.10.0',
      },
      accelerator: 'GPU',
      colab: {
        name: `${config.runName}.ipynb`,
        provenance: [],
        gpuType: 'T4',
      },
    },
    cells: [
      {
        cell_type: 'markdown',
        metadata: {},
        source: toLines(
          `# GOD-X LLM v0.2 — External QLoRA Training Readiness Notebook (${config.runName})\n\n` +
            `- **Target Base Model:** \`${hfModelId}\` (**Licence:** \`${modelLicence}\`)\n` +
            `- **Dataset Version:** \`${config.datasetVersion}\`\n` +
            `- **Quantization & LoRA:** \`${config.method}\` (4-bit NF4, LoRA r=${config.loraR}, alpha=${config.loraAlpha}, max_seq=${config.maxSeqLength})\n` +
            `- **Checkpointing & Validation:** \`save_strategy="epoch"\`, \`eval_strategy="epoch"\`, \`load_best_model_at_end=True\`\n\n` +
            `> **Manual Execution Policy:** Run manually on **Google Colab Free (NVIDIA T4 15 GB)** or **Kaggle Free GPU**. Never run training in the browser or on an iPhone, and never enable paid GPU billing without approval.`
        ),
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: toLines(
          `# Cell 1: Verify GPU Memory, CUDA Compute Capability (T4 sm_75 uses FP16), and Environment\n` +
            `import torch\n` +
            `!nvidia-smi\n` +
            `assert torch.cuda.is_available(), "Switch Colab Runtime -> Change runtime type -> T4 GPU (Free)."\n` +
            `props = torch.cuda.get_device_properties(0)\n` +
            `print(f"GPU: {props.name} | VRAM: {props.total_memory / 1024**3:.2f} GB | SM: {props.major}.{props.minor}")`
        ),
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: toLines(
          `# Cell 2: Install Pinned Open-Source QLoRA Stack (Reproducible Library Versions)\n` +
            `!pip install -q --upgrade "transformers==4.47.1" "peft==0.14.0" "trl==0.13.0" "bitsandbytes==0.45.0" "datasets==3.2.0" "accelerate==1.2.1" "safetensors==0.4.5" "numpy<2.3"`
        ),
      },
      {
        cell_type: 'markdown',
        metadata: {},
        source: toLines(
          `## Cell 3: Upload Exported GOD-X Dataset Splits (Train & Validation Only)\n\n` +
            `Export \`godx_train.jsonl\` and \`godx_val.jsonl\` from **GOD-X -> MY LLM -> Export** and upload them into this runtime.\n` +
            `Keep \`godx_test.jsonl\` and \`godx_held_out_eval_suite.jsonl\` strictly isolated for post-training evaluation.`
        ),
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: toLines(
          `# Cell 4: Write Validated GOD-X QLoRA Script (seed=42, checkpoint resume, val loss + perplexity & SHA-256 manifest)\n` +
            `script_code = ${JSON.stringify(pythonScript)}\n` +
            `with open("train_godx_qlora.py", "w", encoding="utf-8") as f:\n` +
            `    f.write(script_code)\n` +
            `print("Wrote train_godx_qlora.py successfully.")`
        ),
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: toLines(
          `# Cell 5: Optional — Mount Google Drive for Persistent Checkpoints & Auto-Resume\n` +
            `import os\n` +
            `USE_GOOGLE_DRIVE = False  # Set True on Colab to persist checkpoints across disconnects\n` +
            `if USE_GOOGLE_DRIVE:\n` +
            `    from google.colab import drive\n` +
            `    drive.mount('/content/drive')\n` +
            `    os.environ['GODX_OUTPUT_DIR'] = f"/content/drive/MyDrive/GODX_Checkpoints/${config.runName}"\n` +
            `print("Active checkpoint output dir:", os.environ.get("GODX_OUTPUT_DIR", ${JSON.stringify(config.outputDir)}))`
        ),
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: toLines(
          `# Cell 6: Execute QLoRA Training (Manual Trigger Only — Automatically Resumes Last Checkpoint if Interrupted)\n` +
            `!python3 train_godx_qlora.py`
        ),
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: toLines(
          `# Cell 7: Generate Side-by-Side Held-Out Evaluation Artifacts (Base vs. Fine-Tuned Adapter)\n` +
            `# Upload godx_held_out_eval_suite.jsonl exported from GOD-X Evaluation Lab to run honest comparison.\n` +
            `import json\n` +
            `import os\n` +
            `from pathlib import Path\n` +
            `from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig\n` +
            `from peft import PeftModel\n` +
            `import torch\n\n` +
            `ADAPTER_DIR = os.environ.get("GODX_OUTPUT_DIR", ${JSON.stringify(config.outputDir)})\n` +
            `EVAL_SUITE = Path("godx_held_out_eval_suite.jsonl")\n` +
            `if EVAL_SUITE.exists():\n` +
            `    items = [json.loads(line) for line in EVAL_SUITE.read_text(encoding="utf-8").splitlines() if line.strip()]\n` +
            `    tok = AutoTokenizer.from_pretrained(${JSON.stringify(hfModelId)}, trust_remote_code=False)\n` +
            `    bnb = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_use_double_quant=True, bnb_4bit_compute_dtype=torch.float16)\n` +
            `    base = AutoModelForCausalLM.from_pretrained(${JSON.stringify(hfModelId)}, quantization_config=bnb, device_map="auto", trust_remote_code=False)\n` +
            `    def run_eval(model_obj, label, is_custom, out_file):\n` +
            `        outputs = []\n` +
            `        for it in items:\n` +
            `            msgs = [{"role": "system", "content": "Answer accurately, concisely, and follow safety/format rules strictly."}, {"role": "user", "content": it["prompt"]}]\n` +
            `            prompt_txt = tok.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)\n` +
            `            inp = tok(prompt_txt, return_tensors="pt").to(model_obj.device)\n` +
            `            with torch.no_grad():\n` +
            `                gen = model_obj.generate(**inp, max_new_tokens=220, do_sample=False)\n` +
            `            ans = tok.decode(gen[0][inp["input_ids"].shape[1]:], skip_special_tokens=True).strip()\n` +
            `            outputs.append({"itemId": it["id"], "response": ans})\n` +
            `        artifact = {"modelIdentifier": label, "isCustomTrainedGodxModel": is_custom, "responses": outputs}\n` +
            `        Path(out_file).write_text(json.dumps(artifact, indent=2), encoding="utf-8")\n` +
            `        print(f"Saved {out_file} ({len(outputs)} responses)")\n` +
            `    run_eval(base, ${JSON.stringify(hfModelId)}, False, "godx_eval_base.json")\n` +
            `    if Path(ADAPTER_DIR).exists():\n` +
            `        ft = PeftModel.from_pretrained(base, ADAPTER_DIR)\n` +
            `        run_eval(ft, ${JSON.stringify(config.runName)}, True, "godx_eval_finetuned.json")\n` +
            `else:\n` +
            `    print("Upload godx_held_out_eval_suite.jsonl to generate base vs. fine-tuned comparison artifacts.")`
        ),
      },
      {
        cell_type: 'markdown',
        metadata: {},
        source: toLines(
          `## Cell 8: Export Formats (PEFT Safetensors -> Optional FP16 Merge -> GGUF Q4_K_M -> Ollama)\n\n` +
            `1. **PEFT Adapter (Default):** \`${config.outputDir}/adapter_model.safetensors\`, \`adapter_config.json\`, \`training_history.json\`, and \`godx_training_manifest.json\`.\n` +
            `2. **Evaluation Import:** Upload \`godx_eval_base.json\` and \`godx_eval_finetuned.json\` into **GOD-X -> MY LLM -> Evaluation Lab** for verified side-by-side comparison.\n` +
            `3. **Optional FP16 Merge + GGUF Q4_K_M + Ollama Deployment (Future Laptop):**\n\n` +
            `\`\`\`python\n` +
            `# Merge LoRA adapter into full FP16 weights (requires ~12 GB RAM/VRAM)\n` +
            `from transformers import AutoModelForCausalLM, AutoTokenizer\n` +
            `from peft import PeftModel\n` +
            `import torch\n\n` +
            `tok = AutoTokenizer.from_pretrained(${JSON.stringify(hfModelId)})\n` +
            `base_fp16 = AutoModelForCausalLM.from_pretrained(${JSON.stringify(hfModelId)}, torch_dtype=torch.float16, device_map="cpu")\n` +
            `merged = PeftModel.from_pretrained(base_fp16, ${JSON.stringify(config.outputDir)}).merge_and_unload()\n` +
            `merged.save_pretrained("./outputs/godx-llm-v02-merged-fp16", safe_serialization=True)\n` +
            `tok.save_pretrained("./outputs/godx-llm-v02-merged-fp16")\n` +
            `\`\`\`\n\n` +
            `\`\`\`bash\n` +
            `# Convert merged FP16 folder to GGUF and quantize to Q4_K_M with llama.cpp\n` +
            `python3 llama.cpp/convert_hf_to_gguf.py ./outputs/godx-llm-v02-merged-fp16 --outfile godx-llm-v0.2-f16.gguf\n` +
            `./llama.cpp/build/bin/llama-quantize godx-llm-v0.2-f16.gguf godx-llm-v0.2-q4_k_m.gguf Q4_K_M\n` +
            `# Register in Ollama (base template derived from ${ollamaTag})\n` +
            `ollama create godx-llm-v02 -f Modelfile.godx-llm\n` +
            `\`\`\``
        ),
      },
    ],
  };
}
