import crypto from 'node:crypto';
import { GoogleGenAI, Type } from '@google/genai';
import { GOD_CORE_MODEL } from '../shared/godCoreLogic.ts';
import {
  parseGeminiLiveVisionResponse,
  type LiveCameraAnalysisResult,
  type ValidatedCameraAnalyzeRequest,
} from './liveCameraLogic.ts';

/**
 * Resolves the configured server-side multimodal Gemini model.
 * Uses GOD_VISION_MODEL env override when set, otherwise falls back to GOD_CORE_MODEL ('gemini-4-hydrogen'),
 * which is already verified available in the existing GOD-X backend.
 */
export function resolveConfiguredVisionModel(): string {
  const envModel = process.env.GOD_VISION_MODEL?.trim();
  return envModel && envModel.length > 0 ? envModel : GOD_CORE_MODEL;
}

export function isLiveGeminiVisionConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY;
  return Boolean(key && key.trim().length > 0 && key !== 'MY_GEMINI_API_KEY');
}

export interface LiveVisionClientLike {
  generateVisionJson(params: {
    model: string;
    mimeType: string;
    base64Data: string;
    systemInstruction: string;
    prompt: string;
    requestBoundingBoxes: boolean;
  }): Promise<string>;
}

let cachedVisionAiClient: GoogleGenAI | null = null;

function getDefaultServerVisionClient(): LiveVisionClientLike {
  return {
    async generateVisionJson({
      model,
      mimeType,
      base64Data,
      systemInstruction,
      prompt,
      requestBoundingBoxes,
    }) {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
        throw new Error(
          'GEMINI_API_KEY is not configured on the server. Add your Gemini API key in Settings > Secrets.'
        );
      }
      if (!cachedVisionAiClient) {
        cachedVisionAiClient = new GoogleGenAI({
          apiKey,
          httpOptions: {
            headers: {
              'User-Agent': 'aistudio-build',
            },
          },
        });
      }

      const objectProperties: Record<string, unknown> = {
        label: {
          type: Type.STRING,
          description: 'Concise factual name of the visible object.',
        },
        count: {
          type: Type.INTEGER,
          description: 'Number of clearly visible instances of this object.',
        },
        positionDescription: {
          type: Type.STRING,
          description:
            'Where the object appears in the frame (e.g., center-left foreground, right background).',
        },
      };

      if (requestBoundingBoxes) {
        objectProperties.box_2d = {
          type: Type.ARRAY,
          items: { type: Type.INTEGER },
          description:
            'Optional grounded 2D bounding box [ymin, xmin, ymax, xmax] normalized 0..1000 ONLY if clearly localizable; omit if unsure.',
        };
      }

      const response = await cachedVisionAiClient.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: base64Data,
                },
              },
              { text: prompt },
            ],
          },
        ],
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              answer: {
                type: Type.STRING,
                description: 'Direct, factual answer to the user question based solely on the image.',
              },
              sceneDescription: {
                type: Type.STRING,
                description: 'Concise objective description of the visible scene.',
              },
              environmentType: {
                type: Type.STRING,
                description:
                  'Observed environment (e.g., warehouse, robotics lab, desk, office, room, outdoor).',
              },
              totalVisibleObjectCount: {
                type: Type.INTEGER,
                description: 'Total count of distinct foreground/notable visible objects.',
              },
              objects: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: objectProperties,
                  required: ['label', 'count', 'positionDescription'],
                },
              },
              spatialRelationships: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Clear observed spatial relationships (left/right, in front of, above, nearest).',
              },
              obstacles: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Visible physical obstacles or path blockages, if any; empty array if none.',
              },
              safetyHazards: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Visible potential safety hazards, if any; empty array if none.',
              },
              robotsAndMachinery: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Visible robots, industrial equipment, or machinery; empty array if none.',
              },
            },
            required: [
              'answer',
              'sceneDescription',
              'environmentType',
              'totalVisibleObjectCount',
              'objects',
              'spatialRelationships',
              'obstacles',
              'safetyHazards',
              'robotsAndMachinery',
            ],
          },
        },
      });

      return (response.text ?? '').trim();
    },
  };
}

export function formatLiveVisionUpstreamError(err: unknown, modelName: string): {
  statusCode: number;
  message: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('GEMINI_API_KEY is not configured')) {
    return {
      statusCode: 503,
      message: raw,
    };
  }
  if (raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
    return {
      statusCode: 502,
      message: 'Gemini API authentication failed. Please check GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      statusCode: 429,
      message:
        'Gemini API rate limit or quota reached. Pause continuous mode or wait before retrying.',
    };
  }
  if (raw.includes('NOT_FOUND') || raw.includes('404')) {
    return {
      statusCode: 502,
      message: `Configured Gemini vision model ("${modelName}") is unavailable on the upstream API.`,
    };
  }
  return {
    statusCode: 502,
    message: raw || 'Failed to analyze captured image with Gemini Vision.',
  };
}

/**
 * Analyzes a real user-captured camera image via server-side Gemini multimodal API.
 * Strictly never logs private image bytes or base64 data.
 */
export async function analyzeLiveCameraImage(
  validatedReq: ValidatedCameraAnalyzeRequest,
  deps?: {
    visionClient?: LiveVisionClientLike;
    modelName?: string;
  }
): Promise<LiveCameraAnalysisResult> {
  const modelName = deps?.modelName ?? resolveConfiguredVisionModel();
  const client = deps?.visionClient ?? getDefaultServerVisionClient();
  const startedAt = Date.now();

  const systemInstruction = [
    'You are GOD-X VisionBench Live Camera Vision AI.',
    'Analyze ONLY what is genuinely visible in the supplied real camera photograph.',
    'Never invent objects, never fabricate bounding boxes, and never claim to see robots, obstacles, or safety hazards that are not actually visible.',
    'If a category (such as robotsAndMachinery, obstacles, or safetyHazards) has nothing genuinely visible in the image, return an empty array [].',
    'Be concise, factual, and direct when answering the user question.',
    validatedReq.requestBoundingBoxes
      ? 'For clearly visible individual objects, you may include grounded box_2d [ymin, xmin, ymax, xmax] normalized 0..1000. Omit box_2d whenever localization is uncertain.'
      : 'Do not include box_2d coordinates.',
  ].join(' ');

  const prompt = [
    `User question: ${validatedReq.question}`,
    'Inspect the captured camera image for object identification, object counting, scene description, object positions, spatial relationships, obstacles, safety hazards, robots/machinery, warehouse context, and everyday objects.',
  ].join('\n');

  const rawJsonText = await client.generateVisionJson({
    model: modelName,
    mimeType: validatedReq.image.mimeType,
    base64Data: validatedReq.image.base64Data,
    systemInstruction,
    prompt,
    requestBoundingBoxes: validatedReq.requestBoundingBoxes,
  });

  const latencyMs = Math.max(1, Date.now() - startedAt);
  const analysisId = `vbcam-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

  return parseGeminiLiveVisionResponse(rawJsonText, {
    analysisId,
    modelName,
    mode: validatedReq.mode,
    question: validatedReq.question,
    latencyMs,
  });
}
