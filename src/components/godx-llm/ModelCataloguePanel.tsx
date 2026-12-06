import React, { useMemo, useState } from 'react';
import { Check, Cpu, ExternalLink, Info, ShieldCheck } from 'lucide-react';
import { OPEN_WEIGHT_MODEL_CATALOGUE } from '../../godx-llm/modelCatalogue';
import type { OpenWeightModelCandidate } from '../../godx-llm/types';

export interface ModelCataloguePanelProps {
  selectedBaseModelId: string;
  onSelectBaseModel: (modelId: string) => void;
}

const FAMILIES = ['All', 'Qwen', 'Gemma', 'Mistral', 'DeepSeek'] as const;

export const ModelCataloguePanel: React.FC<ModelCataloguePanelProps> = ({
  selectedBaseModelId,
  onSelectBaseModel,
}) => {
  const [familyFilter, setFamilyFilter] = useState<(typeof FAMILIES)[number]>('All');
  const [colabOnly, setColabOnly] = useState(false);

  const filteredModels = useMemo(() => {
    return OPEN_WEIGHT_MODEL_CATALOGUE.filter((m) => {
      if (familyFilter !== 'All' && m.family !== familyFilter) return false;
      if (colabOnly && !m.hardwareRequirements.colabFreeT4Fit) return false;
      return true;
    });
  }, [familyFilter, colabOnly]);

  const selectedModel: OpenWeightModelCandidate =
    OPEN_WEIGHT_MODEL_CATALOGUE.find((m) => m.id === selectedBaseModelId) ??
    OPEN_WEIGHT_MODEL_CATALOGUE[0];

  return (
    <div className="space-y-6">
      {/* Header & Filter Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Open-Weight Base Model Catalogue</h2>
          <p className="text-xs sm:text-sm text-slate-400">
            Permissively licensed candidates for external Colab/Kaggle QLoRA fine-tuning and future
            local Ollama execution. Weights are never downloaded onto your iPhone or browser.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setColabOnly((v) => !v)}
          className={`min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-medium border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            colabOnly
              ? 'bg-cyan-400/15 text-cyan-200 border-cyan-400/40'
              : 'bg-[#0d121b] text-slate-300 border-white/[0.08] hover:border-white/[0.16]'
          }`}
        >
          {colabOnly ? 'Showing Colab Free T4 Fit Only' : 'Filter: Colab Free T4 Fit'}
        </button>
      </div>

      {/* Family Filter Controls */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
        {FAMILIES.map((family) => (
          <button
            key={family}
            type="button"
            onClick={() => setFamilyFilter(family)}
            className={`min-h-[38px] px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              familyFilter === family
                ? 'bg-cyan-400/15 text-cyan-200 border border-cyan-400/35'
                : 'bg-[#0d121b] text-slate-400 hover:text-white border border-white/[0.07]'
            }`}
          >
            {family}
          </button>
        ))}
      </div>

      {/* Candidate List */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {filteredModels.map((model) => {
          const isSelected = model.id === selectedBaseModelId;
          return (
            <div
              key={model.id}
              data-testid={`model-card-${model.id}`}
              className={`rounded-2xl p-4 sm:p-5 bg-[#0d121b] border transition-colors flex flex-col justify-between gap-4 ${
                isSelected ? 'border-cyan-400/50' : 'border-white/[0.07]'
              }`}
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-base font-semibold text-white">{model.name}</h3>
                    <p className="text-xs text-slate-400 mt-0.5 tabular-nums">
                      {model.parameterLabel} · {model.licence} ·{' '}
                      {(model.contextLengthTokens / 1024).toFixed(0)}K context
                      {model.visionSupport ? ' · Vision + Text' : ' · Text'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectBaseModel(model.id)}
                    aria-pressed={isSelected}
                    className={`min-h-[38px] px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      isSelected
                        ? 'bg-cyan-400 text-[#041017]'
                        : 'bg-white/[0.06] hover:bg-white/[0.12] text-slate-200'
                    }`}
                  >
                    {isSelected ? (
                      <span className="inline-flex items-center gap-1">
                        <Check className="w-3.5 h-3.5" /> Selected
                      </span>
                    ) : (
                      'Select Base'
                    )}
                  </button>
                </div>

                <p className="text-xs text-slate-300 leading-relaxed">{model.rationale}</p>

                {/* Hardware & Capability Metrics */}
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 pt-3 border-t border-white/[0.06] text-xs">
                  <div>
                    <dt className="text-slate-500">4-bit QLoRA VRAM</dt>
                    <dd className="text-slate-200 font-mono tabular-nums">
                      ~{model.hardwareRequirements.qlora4BitTrainingVramGb} GB
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">FP16 Full VRAM</dt>
                    <dd className="text-slate-200 font-mono tabular-nums">
                      ~{model.hardwareRequirements.fp16TrainingVramGb} GB
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Tool Calling</dt>
                    <dd className="text-slate-200 capitalize">
                      {model.toolCallingSupport.replace('_', ' ')}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Colab Free T4 (15 GB)</dt>
                    <dd
                      className={
                        model.hardwareRequirements.colabFreeT4Fit
                          ? 'text-emerald-400 font-medium'
                          : 'text-amber-400 font-medium'
                      }
                    >
                      {model.hardwareRequirements.colabFreeT4Fit
                        ? 'Compatible (4-bit QLoRA)'
                        : 'Incompatible (Use Kaggle T4×2)'}
                    </dd>
                  </div>
                </dl>

                {/* Licence & Commercial Terms */}
                <div className="pt-3 border-t border-white/[0.06] space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400 font-medium">Commercial &amp; Licence Terms</span>
                    <a
                      href={model.licenceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-cyan-300 hover:text-cyan-200 whitespace-nowrap"
                    >
                      <span>{model.licence}</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                  <p className="text-slate-400 leading-relaxed">{model.commercialConditions}</p>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Selected Base Model Compatibility Matrix */}
      <section className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-cyan-400 shrink-0" />
            <h3 className="text-sm font-semibold text-white">
              Runtime Compatibility Matrix — {selectedModel.name}
            </h3>
          </div>
          <span className="text-xs font-mono text-slate-400 truncate">
            HF: {selectedModel.huggingFaceId} · Ollama: {selectedModel.ollamaTag}
          </span>
        </div>

        <div className="divide-y divide-white/[0.06]">
          {selectedModel.runtimeCompatibility.map((entry) => (
            <div
              key={entry.runtimeId}
              className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 text-xs"
            >
              <div className="flex items-center gap-2.5">
                <span
                  className={`font-medium whitespace-nowrap ${
                    entry.compatible ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  {entry.compatible ? 'Compatible' : 'Incompatible'}
                </span>
                <span className="text-slate-500" aria-hidden="true">
                  ·
                </span>
                <span className="font-mono text-slate-200">{entry.runtimeId}</span>
              </div>
              <p className="text-slate-400 sm:text-right">{entry.note}</p>
            </div>
          ))}
        </div>

        <div className="pt-3 border-t border-white/[0.06] flex items-start gap-2.5 text-xs text-slate-400">
          <ShieldCheck className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
          <p>
            <strong className="text-slate-200">iPhone &amp; Browser Guard:</strong>{' '}
            {selectedModel.hardwareRequirements.iphoneNote} Future local inference via Ollama needs{' '}
            <span className="font-mono text-slate-200 tabular-nums">
              ~{selectedModel.hardwareRequirements.gguf4BitInferenceRamGb} GB RAM
            </span>{' '}
            in 4-bit GGUF format.
          </p>
        </div>

        <div className="pt-2 flex items-start gap-2 text-xs text-slate-500">
          <Info className="w-4 h-4 shrink-0 mt-0.5" />
          <p>
            Inference options: {selectedModel.inferenceOptions.join(' · ')}
          </p>
        </div>
      </section>
    </div>
  );
};
