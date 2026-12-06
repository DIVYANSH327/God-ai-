import {
  ALLOWED_CAMERA_MIME_TYPES,
  MAX_CAMERA_IMAGE_BYTES,
  MAX_CAMERA_QUESTION_LENGTH,
  type AllowedCameraMimeType,
  type LiveCameraAnalysisResult,
} from '../visionbench/liveCameraLogic';

export interface ChatImageAttachment {
  dataUrl: string;
  mimeType: AllowedCameraMimeType;
  fileName: string;
  byteLength: number;
  width?: number;
  height?: number;
  source: 'upload' | 'camera';
}

export interface EphemeralChatVisionMeta {
  /** Ephemeral in-memory image preview (never persisted to Firestore without consent). */
  image?: ChatImageAttachment;
  /** Original question asked about this image. */
  question?: string;
  /** Verified structured output returned directly by Gemini Vision. */
  analysis?: LiveCameraAnalysisResult;
  /** Whether the user initiated this turn via voice so GOD-X speaks the reply. */
  spokenResponseRequested?: boolean;
}

export interface ChatImageValidationResult {
  valid: boolean;
  mimeType?: AllowedCameraMimeType;
  error?: string;
}

/**
 * Optional unobtrusive quick prompts shown when an image is attached in Chat.
 */
export const VISION_QUICK_ACTIONS: readonly string[] = [
  'Describe this image',
  'Identify objects',
  'Count objects',
  'Explain the scene',
  'Detect possible obstacles',
  'Read visible text',
] as const;

export function validateChatImageFile(input: {
  type: string;
  size: number;
  name?: string;
}): ChatImageValidationResult {
  const normalizedType = input.type.trim().toLowerCase();
  if (!ALLOWED_CAMERA_MIME_TYPES.includes(normalizedType as AllowedCameraMimeType)) {
    return {
      valid: false,
      error: 'Only JPEG, PNG, and WebP images are supported.',
    };
  }
  if (!Number.isFinite(input.size) || input.size <= 0) {
    return {
      valid: false,
      error: 'Selected image file is empty.',
    };
  }
  if (input.size > MAX_CAMERA_IMAGE_BYTES) {
    return {
      valid: false,
      error: 'Image exceeds the 4 MB maximum upload size.',
    };
  }
  return {
    valid: true,
    mimeType: normalizedType as AllowedCameraMimeType,
  };
}

export function canSubmitComposer(input: {
  text: string;
  hasAttachment: boolean;
  isStreaming: boolean;
  emergencyStop: boolean;
}): boolean {
  if (input.isStreaming || input.emergencyStop) {
    return false;
  }
  return input.text.trim().length > 0 || input.hasAttachment;
}

export interface InlineVisionRequestPayload {
  imageBase64: string;
  mimeType: AllowedCameraMimeType;
  question: string;
  mode: 'capture';
  requestBoundingBoxes: false;
  consentGranted: true;
}

/**
 * Builds a validated payload for the existing authenticated Gemini Vision endpoint
 * (`/api/visionbench/live-camera/analyze`) without duplicating APIs or fabricating boxes.
 */
export function buildInlineVisionRequestPayload(
  attachment: ChatImageAttachment,
  rawQuestion: string
): InlineVisionRequestPayload {
  const trimmed = rawQuestion.trim().slice(0, MAX_CAMERA_QUESTION_LENGTH);
  return {
    imageBase64: attachment.dataUrl,
    mimeType: attachment.mimeType,
    question: trimmed || 'Describe this image and highlight any key details.',
    mode: 'capture',
    requestBoundingBoxes: false,
    consentGranted: true,
  };
}

export interface VerifiedVisualObservationGroup {
  title: string;
  items: string[];
}

export interface VerifiedInlineVisionSummary {
  answer: string;
  sceneOverview: string | null;
  environmentType: string | null;
  totalVisibleObjectCount: number | null;
  modelName: string;
  groups: VerifiedVisualObservationGroup[];
}

/**
 * Extracts strictly verified visual observations returned by the Gemini Vision model.
 * Never fabricates detection coordinates, confidence scores, or bounding boxes.
 */
export function extractVerifiedVisualObservations(
  result: LiveCameraAnalysisResult
): VerifiedInlineVisionSummary {
  const answer =
    (result.answer && result.answer.trim()) ||
    (result.sceneDescription && result.sceneDescription.trim()) ||
    'Image analyzed.';

  const rawOverview = result.sceneDescription?.trim() || '';
  const sceneOverview =
    rawOverview.length > 0 && rawOverview !== answer ? rawOverview : null;

  const groups: VerifiedVisualObservationGroup[] = [];

  if (Array.isArray(result.objects) && result.objects.length > 0) {
    groups.push({
      title: 'Observed Objects',
      items: result.objects.map((obj) => {
        const countTag = obj.count > 1 ? ` (×${obj.count})` : '';
        const posTag = obj.positionDescription ? ` — ${obj.positionDescription}` : '';
        return `${obj.label}${countTag}${posTag}`;
      }),
    });
  }

  if (Array.isArray(result.spatialRelationships) && result.spatialRelationships.length > 0) {
    groups.push({
      title: 'Spatial Relationships',
      items: result.spatialRelationships,
    });
  }

  if (Array.isArray(result.obstacles) && result.obstacles.length > 0) {
    groups.push({
      title: 'Possible Obstacles',
      items: result.obstacles,
    });
  }

  if (Array.isArray(result.robotsAndMachinery) && result.robotsAndMachinery.length > 0) {
    groups.push({
      title: 'Robots & Machinery',
      items: result.robotsAndMachinery,
    });
  }

  if (Array.isArray(result.safetyHazards) && result.safetyHazards.length > 0) {
    groups.push({
      title: 'Safety Observations',
      items: result.safetyHazards,
    });
  }

  return {
    answer,
    sceneOverview,
    environmentType:
      result.environmentType && result.environmentType !== 'Unclassified'
        ? result.environmentType
        : null,
    totalVisibleObjectCount:
      typeof result.totalVisibleObjectCount === 'number' &&
      Number.isFinite(result.totalVisibleObjectCount)
        ? result.totalVisibleObjectCount
        : null,
    modelName: result.modelName || 'Gemini Vision',
    groups,
  };
}

/**
 * Maps HTTP and network failures from the Gemini Vision endpoint into clear,
 * honest user-facing messages without masking unauthorized or upstream errors.
 */
export function classifyInlineVisionFailure(statusCode: number, rawMessage?: string): string {
  const cleaned = (rawMessage || '').trim();
  if (statusCode === 401 || statusCode === 403) {
    return (
      cleaned ||
      'Authentication required. Sign in with Google to analyze images with Gemini Vision.'
    );
  }
  if (statusCode === 413) {
    return cleaned || 'Image exceeds the 4 MB maximum upload size.';
  }
  if (statusCode === 429) {
    return cleaned || 'Gemini Vision rate limit reached. Please wait a moment and try again.';
  }
  if (statusCode === 503) {
    return (
      cleaned ||
      'Gemini Vision is currently unavailable because GEMINI_API_KEY is not configured on the backend.'
    );
  }
  return cleaned || `Gemini Vision request failed (HTTP ${statusCode}).`;
}

/**
 * Formats a genuine Gemini Vision API analysis payload into clean Markdown for
 * the Chat stream without fabricating detections, counts, or bounding boxes.
 */
export function formatVisionAnalysisAsMarkdown(
  result: LiveCameraAnalysisResult,
  question: string
): string {
  const sections: string[] = [];

  if (result.answer && result.answer.trim()) {
    sections.push(result.answer.trim());
  } else if (result.sceneDescription && result.sceneDescription.trim()) {
    sections.push(result.sceneDescription.trim());
  } else {
    sections.push(`Image analyzed for: "${question}"`);
  }

  if (
    result.sceneDescription &&
    result.sceneDescription.trim() &&
    result.sceneDescription.trim() !== result.answer?.trim()
  ) {
    sections.push(`### Scene Overview\n${result.sceneDescription.trim()}`);
  }

  if (Array.isArray(result.objects) && result.objects.length > 0) {
    const objectLines = result.objects.map((obj) => {
      const countText = obj.count > 1 ? ` (×${obj.count})` : '';
      const posText = obj.positionDescription ? ` — ${obj.positionDescription}` : '';
      return `- **${obj.label}**${countText}${posText}`;
    });
    sections.push(`### Observed Objects\n${objectLines.join('\n')}`);
  }

  if (Array.isArray(result.spatialRelationships) && result.spatialRelationships.length > 0) {
    sections.push(
      `### Spatial Relationships\n${result.spatialRelationships.map((r) => `- ${r}`).join('\n')}`
    );
  }

  if (Array.isArray(result.obstacles) && result.obstacles.length > 0) {
    sections.push(`### Obstacles\n${result.obstacles.map((o) => `- ${o}`).join('\n')}`);
  }

  if (Array.isArray(result.robotsAndMachinery) && result.robotsAndMachinery.length > 0) {
    sections.push(
      `### Robots & Machinery\n${result.robotsAndMachinery.map((r) => `- ${r}`).join('\n')}`
    );
  }

  if (Array.isArray(result.safetyHazards) && result.safetyHazards.length > 0) {
    sections.push(
      `### Safety Observations\n${result.safetyHazards.map((s) => `- ${s}`).join('\n')}`
    );
  }

  return sections.join('\n\n');
}
