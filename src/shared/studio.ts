export const models = [
  { id: 'qwen3.8:27b', name: 'Qwen 3.8', size: '27B', use: 'Complex reasoning and code' },
  { id: 'qwen3:0.6b', name: 'Qwen 3', size: '0.6B', use: 'Short explanations and drafts' },
  { id: 'smollm2:135m', name: 'SmolLM2', size: '135M', use: 'Simple text and runtime checks' },
] as const;
export type ModelId = typeof models[number]['id'];
export type StudioResult = {
  answer: string; tokens: number; truncated: boolean; model: ModelId;
  elapsedMs: number; runtime: 'Ollama' | 'llama.cpp';
};
export function validTask(input: unknown): input is {model: ModelId; prompt: string} {
  if (!input || typeof input !== 'object') return false;
  const { model, prompt } = input as Record<string,unknown>;
  return Object.keys(input).length === 2 && models.some(m => m.id === model)
    && typeof prompt === 'string' && !!prompt.trim() && new TextEncoder().encode(prompt).length <= 3000;
}
