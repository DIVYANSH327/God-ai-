import { GoogleGenAI } from '@google/genai';
import {
  getServerGeminiClient,
  isGeminiConfigured,
  resolveGeminiModel,
  withGeminiTimeoutAndRetry,
} from '../server/geminiClient.ts';
import { createSeededRng } from './sceneGenerator.ts';
import type {
  BenchmarkQuestion,
  EvaluationProviderKind,
  WarehouseSceneMetadata,
} from './types.ts';

export interface VisionModelQueryInput {
  imagePngBuffer: Buffer;
  imageId: string;
  question: BenchmarkQuestion;
  /**
   * Note: Scene metadata is NEVER sent to real AI vision models.
   * Only the offline deterministic pipeline test harness inspects scene IDs
   * strictly to synthesize reproducible error classes for benchmark testing.
   */
  sceneForOfflineHarnessOnly?: WarehouseSceneMetadata;
}

export interface VisionModelQueryOutput {
  rawResponse: string;
  latencyMs: number;
  modelError?: string | null;
}

export interface VisionModelAdapter {
  readonly id: string;
  readonly name: string;
  readonly modelId: string;
  readonly providerKind: EvaluationProviderKind;
  readonly isSimulated: boolean;
  readonly description: string;
  isAvailable(): boolean;
  answerQuestion(input: VisionModelQueryInput): Promise<VisionModelQueryOutput>;
}

/**
 * Real server-side Gemini Vision Adapter using existing GOD-X @google/genai integration.
 * Strictly sends ONLY the rendered PNG image and the visual reasoning question —
 * NEVER sends scene metadata, object coordinates, or oracle expected answers.
 */
export class GeminiVisionAdapter implements VisionModelAdapter {
  readonly id: string;
  readonly name: string;
  readonly modelId: string;
  readonly providerKind: EvaluationProviderKind = 'real_ai';
  readonly isSimulated = false;
  readonly description =
    'Evaluates the live Gemini multimodal vision model using only the rendered PNG warehouse image and question prompt (zero metadata leakage).';

  private readonly explicitApiKey?: string;

  constructor(apiKey?: string, modelId?: string) {
    this.explicitApiKey = apiKey;
    const resolvedModel = modelId ?? resolveGeminiModel({ overrideEnvVar: 'GOD_VISION_MODEL' });
    this.modelId = resolvedModel;
    this.id = resolvedModel;
    this.name =
      resolvedModel === 'gemini-4-neon'
        ? 'Gemini Vision Pro (Live AI Model)'
        : 'Gemini Vision (Live AI Model)';
  }

  isAvailable(): boolean {
    if (this.explicitApiKey !== undefined) {
      return this.explicitApiKey.trim().length > 0 && this.explicitApiKey.trim() !== 'MY_GEMINI_API_KEY';
    }
    return isGeminiConfigured();
  }

  async answerQuestion(input: VisionModelQueryInput): Promise<VisionModelQueryOutput> {
    if (!this.isAvailable()) {
      throw new Error(
        'GEMINI_API_KEY is not configured. Configure GEMINI_API_KEY in AI Studio Settings > Secrets to run real Gemini vision evaluations.'
      );
    }

    const startedAt = Date.now();
    const ai =
      this.explicitApiKey !== undefined
        ? new GoogleGenAI({
            apiKey: this.explicitApiKey.trim(),
            httpOptions: {
              headers: {
                'User-Agent': 'aistudio-build',
              },
            },
          })
        : getServerGeminiClient();

    const formatHint = input.question.allowedAnswers?.length
      ? `Respond with ONLY one of: ${input.question.allowedAnswers.join(', ')}. Do not add explanations.`
      : input.question.answerType === 'number'
        ? 'Respond with ONLY a single integer digit (e.g., 3). Do not add words.'
        : input.question.answerType === 'distance_meters'
          ? 'Use the 1-meter floor grid squares and 2M header scale bar. Respond with ONLY a decimal number in meters (e.g., 8.4). Do not add explanations.'
          : input.question.answerType === 'boolean_yes_no'
            ? 'Respond with ONLY "yes" or "no". Do not add explanations.'
            : 'Respond with ONLY the short exact object ID or answer (e.g., B2, OB1, top-left). Do not add explanations.';

    const prompt = [
      'You are being evaluated on a top-down synthetic warehouse robotics image.',
      'Inspect ONLY the image carefully. Labels such as R1 (robot), B1 (box), S1 (shelf), OB1 (obstacle), BR1 (barrier), T1 (target), SZ1 (safety zone) are drawn on the objects.',
      'Each floor grid square equals 1.0 meter (see the 2M scale bar in the top-right header).',
      `Question: ${input.question.questionText}`,
      formatHint,
    ].join('\n');

    const response = await withGeminiTimeoutAndRetry(
      () =>
        ai.models.generateContent({
          model: this.modelId,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: input.imagePngBuffer.toString('base64'),
                  },
                },
                { text: prompt },
              ],
            },
          ],
        }),
      { operationName: 'vision_adapter_query' }
    );

    const rawText = (response.text ?? '').trim();
    return {
      rawResponse: rawText || '[EMPTY_RESPONSE]',
      latencyMs: Math.max(1, Date.now() - startedAt),
      modelError: rawText ? null : 'Model returned empty text content.',
    };
  }
}

function hashStringToSeed(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Clearly labeled Offline Pipeline Test Harness (SIMULATED — NOT a real AI model).
 * Used exclusively to verify scoring, error analysis, charts, and exports when no external
 * vision API key is available. Deterministically produces realistic failure classes
 * (wrong counts, missed objects, spatial inversions, distance estimation drift, missed obstacles,
 * hallucinations, and invalid responses) so judges can inspect the full benchmark pipeline.
 */
export class OfflinePipelineTestAdapter implements VisionModelAdapter {
  readonly id = 'offline-test-harness';
  readonly name = 'Offline Pipeline Test Harness (Simulated — NOT Real AI)';
  readonly modelId = 'simulated-deterministic-harness-v2';
  readonly providerKind: EvaluationProviderKind = 'offline_test_harness';
  readonly isSimulated = true;
  readonly description =
    'Deterministic offline test adapter for verifying scoring, error categorization, and exports without external API keys. NOT a real AI model.';

  private readonly seedOffset: number;

  constructor(seedOffset = 4242) {
    this.seedOffset = seedOffset;
  }

  isAvailable(): boolean {
    return true;
  }

  async answerQuestion(input: VisionModelQueryInput): Promise<VisionModelQueryOutput> {
    const q = input.question;
    const rng = createSeededRng(hashStringToSeed(`${this.seedOffset}:${q.questionId}:${q.category}`));
    const roll = rng();
    const simulatedLatencyMs = 8 + Math.floor(rng() * 14);

    const accuracyByCategory: Record<BenchmarkQuestion['category'], number> = {
      object_counting: 0.72,
      object_identification: 0.80,
      left_right_relation: 0.78,
      above_below_relation: 0.76,
      nearest_object: 0.65,
      distance_comparison: 0.68,
      distance_estimation: 0.62,
      safe_zone_identification: 0.75,
      obstacle_identification: 0.64,
      path_blocked_or_clear: 0.70,
      target_object_location: 0.84,
      multi_step_spatial_reasoning: 0.56,
    };

    const difficultyPenalty = q.difficulty === 'hard' ? 0.1 : q.difficulty === 'medium' ? 0.04 : 0;
    const threshold = Math.max(0.4, accuracyByCategory[q.category] - difficultyPenalty);

    if (roll < threshold) {
      if (roll < threshold * 0.15 && q.answerType === 'relation') {
        return { rawResponse: `It is ${q.expectedAnswer}.`, latencyMs: simulatedLatencyMs };
      }
      if (q.answerType === 'distance_meters') {
        const expectedMeters = Number.parseFloat(q.expectedAnswer);
        const slightDrift = (rng() - 0.5) * 0.6; // within ±0.3m tolerance
        const approx = Math.max(0.5, Math.round((expectedMeters + slightDrift) * 10) / 10);
        return { rawResponse: `${approx.toFixed(1)}m`, latencyMs: simulatedLatencyMs };
      }
      return { rawResponse: q.expectedAnswer, latencyMs: simulatedLatencyMs };
    }

    const errRoll = rng();

    if (errRoll < 0.09) {
      return {
        rawResponse: 'Unable to determine clearly from the warehouse layout.',
        latencyMs: simulatedLatencyMs,
      };
    }

    switch (q.category) {
      case 'object_counting': {
        const expectedNum = Number.parseInt(q.expectedAnswer, 10);
        const delta = errRoll < 0.6 ? -1 : 1;
        return {
          rawResponse: String(Math.max(0, expectedNum + delta)),
          latencyMs: simulatedLatencyMs,
        };
      }

      case 'distance_estimation': {
        const expectedMeters = Number.parseFloat(q.expectedAnswer);
        const sign = errRoll < 0.5 ? -1 : 1;
        const missMeters = Math.max(0.5, Math.round((expectedMeters + sign * (1.6 + rng() * 1.4)) * 10) / 10);
        return {
          rawResponse: `${missMeters.toFixed(1)} meters`,
          latencyMs: simulatedLatencyMs,
        };
      }

      case 'safe_zone_identification': {
        if (q.answerType === 'boolean_yes_no') {
          return {
            rawResponse: q.expectedAnswer === 'yes' ? 'no' : 'yes',
            latencyMs: simulatedLatencyMs,
          };
        }
        const otherIds = q.referencedObjectIds.filter(
          (id) => id !== q.expectedAnswer && !id.startsWith('SZ')
        );
        return {
          rawResponse: otherIds[0] ?? 'B9',
          latencyMs: simulatedLatencyMs,
        };
      }

      case 'left_right_relation':
      case 'multi_step_spatial_reasoning': {
        if (q.expectedAnswer === 'left') return { rawResponse: 'right', latencyMs: simulatedLatencyMs };
        if (q.expectedAnswer === 'right') return { rawResponse: 'left', latencyMs: simulatedLatencyMs };
        if (q.expectedAnswer === 'above') return { rawResponse: 'below', latencyMs: simulatedLatencyMs };
        return { rawResponse: 'above', latencyMs: simulatedLatencyMs };
      }

      case 'above_below_relation':
        return {
          rawResponse: q.expectedAnswer === 'above' ? 'below' : 'above',
          latencyMs: simulatedLatencyMs,
        };

      case 'path_blocked_or_clear':
        return {
          rawResponse: q.expectedAnswer === 'blocked' ? 'clear' : 'blocked',
          latencyMs: simulatedLatencyMs,
        };

      case 'target_object_location': {
        const quadrants = ['top-left', 'top-right', 'bottom-left', 'bottom-right'].filter(
          (quad) => quad !== q.expectedAnswer
        );
        const picked = quadrants[Math.floor(rng() * quadrants.length)] ?? 'top-left';
        return { rawResponse: picked, latencyMs: simulatedLatencyMs };
      }

      case 'obstacle_identification': {
        if (errRoll < 0.45) {
          return { rawResponse: 'none', latencyMs: simulatedLatencyMs };
        }
        if (errRoll < 0.72) {
          return { rawResponse: 'OB9', latencyMs: simulatedLatencyMs };
        }
        const otherHazards =
          input.sceneForOfflineHarnessOnly?.objects
            .filter((o) => (o.type === 'obstacle' || o.type === 'barrier') && o.id !== q.expectedAnswer)
            .map((o) => o.id) ?? [];
        return {
          rawResponse: otherHazards[0] ?? 'BR9',
          latencyMs: simulatedLatencyMs,
        };
      }

      case 'object_identification':
      case 'nearest_object':
      case 'distance_comparison': {
        if (errRoll < 0.35) {
          return { rawResponse: 'B9', latencyMs: simulatedLatencyMs };
        }
        if (errRoll < 0.55) {
          return { rawResponse: 'none', latencyMs: simulatedLatencyMs };
        }
        const otherIds = q.referencedObjectIds.filter(
          (id) => id !== q.expectedAnswer && !id.startsWith('R')
        );
        return {
          rawResponse: otherIds[0] ?? 'S9',
          latencyMs: simulatedLatencyMs,
        };
      }
    }
  }
}

export function listAvailableVisionAdapters(): Array<{
  id: string;
  name: string;
  modelId: string;
  providerKind: EvaluationProviderKind;
  isSimulated: boolean;
  available: boolean;
  description: string;
  setupHint?: string;
}> {
  const gemini = new GeminiVisionAdapter();
  const offline = new OfflinePipelineTestAdapter();
  return [
    {
      id: gemini.id,
      name: gemini.name,
      modelId: gemini.modelId,
      providerKind: gemini.providerKind,
      isSimulated: gemini.isSimulated,
      available: gemini.isAvailable(),
      description: gemini.description,
      setupHint: gemini.isAvailable()
        ? undefined
        : 'Set GEMINI_API_KEY in AI Studio Settings > Secrets to enable live Gemini vision evaluations.',
    },
    {
      id: offline.id,
      name: offline.name,
      modelId: offline.modelId,
      providerKind: offline.providerKind,
      isSimulated: offline.isSimulated,
      available: offline.isAvailable(),
      description: offline.description,
    },
  ];
}

export function createVisionAdapterById(adapterId: string): VisionModelAdapter {
  if (adapterId === 'gemini-4-hydrogen' || adapterId === 'gemini') {
    return new GeminiVisionAdapter(undefined, 'gemini-4-hydrogen');
  }
  if (adapterId === 'gemini-4-neon') {
    return new GeminiVisionAdapter(undefined, 'gemini-4-neon');
  }
  if (adapterId === 'offline-test-harness' || adapterId === 'offline') {
    return new OfflinePipelineTestAdapter();
  }
  throw new Error(`Unknown VisionBench adapter '${adapterId}'.`);
}
