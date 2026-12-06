export type AllowedCameraMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

export const ALLOWED_CAMERA_MIME_TYPES: readonly AllowedCameraMimeType[] = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export const MAX_CAMERA_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap
export const MAX_CAMERA_QUESTION_LENGTH = 500;
export const DEFAULT_CAMERA_QUESTION =
  'What do you see? Identify visible objects, count them, describe their spatial layout, and note any obstacles, machinery, or safety hazards.';

export const CONTINUOUS_INTERVAL_OPTIONS_SEC = [5, 8, 12, 15] as const;
export const MAX_CONTINUOUS_FRAMES_PER_SESSION = 10;

export const LIVE_CAMERA_QUICK_PROMPTS: readonly string[] = [
  'What do you see?',
  'How many objects are visible?',
  'Is there an obstacle in front of the robot?',
  'Which object is closest to the camera?',
  'Describe this environment.',
  'Identify potential safety hazards.',
] as const;

export type LiveCameraMode = 'capture' | 'continuous';

export interface GroundedBoundingBox {
  /** Normalized 0..1000 coordinates returned directly by the vision model */
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

export interface LiveVisionDetectedObject {
  label: string;
  count: number;
  positionDescription: string;
  box2d: GroundedBoundingBox | null;
}

export interface LiveCameraAnalysisResult {
  analysisId: string;
  timestamp: string;
  modelName: string;
  mode: LiveCameraMode;
  question: string;
  answer: string;
  sceneDescription: string;
  environmentType: string;
  totalVisibleObjectCount: number | null;
  objects: LiveVisionDetectedObject[];
  spatialRelationships: string[];
  obstacles: string[];
  safetyHazards: string[];
  robotsAndMachinery: string[];
  hasGroundedBoxes: boolean;
  latencyMs: number;
  status: 'completed' | 'failed';
}

export interface LiveCameraHistoryEntry {
  id: string;
  /** Ephemeral local data URL (cleared when user deletes or clears images) */
  imageDataUrl: string | null;
  imageMimeType: AllowedCameraMimeType;
  imageDimensions: { width: number; height: number } | null;
  question: string;
  modelName: string;
  mode: LiveCameraMode;
  timestamp: string;
  status: 'completed' | 'failed';
  errorMessage?: string;
  result?: LiveCameraAnalysisResult;
  persistedLocally: boolean;
}

export interface ValidatedCameraImage {
  mimeType: AllowedCameraMimeType;
  base64Data: string;
  byteLength: number;
}

export type CameraValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; statusCode: number };

function matchesMagicBytes(buf: Buffer, mimeType: AllowedCameraMimeType): boolean {
  if (mimeType === 'image/jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mimeType === 'image/webp') {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

/**
 * Validates image MIME type, base64 encoding, decoded byte size (<= 4 MiB),
 * and binary magic bytes so spoofed, corrupt, or oversized uploads are rejected.
 */
export function validateAndDecodeCameraImage(input: {
  imageBase64: unknown;
  mimeType: unknown;
}): CameraValidationResult<ValidatedCameraImage> {
  if (typeof input.mimeType !== 'string') {
    return { ok: false, error: 'Image MIME type is required.', statusCode: 400 };
  }
  const normalizedMime = input.mimeType.trim().toLowerCase() as AllowedCameraMimeType;
  if (!ALLOWED_CAMERA_MIME_TYPES.includes(normalizedMime)) {
    return {
      ok: false,
      error: `Unsupported image MIME type "${input.mimeType}". Allowed types: ${ALLOWED_CAMERA_MIME_TYPES.join(', ')}.`,
      statusCode: 400,
    };
  }

  if (typeof input.imageBase64 !== 'string' || input.imageBase64.trim().length === 0) {
    return { ok: false, error: 'Captured image data is empty or missing.', statusCode: 400 };
  }

  let rawBase64 = input.imageBase64.trim();
  const dataUrlMatch = rawBase64.match(/^data:([a-z0-9/+.-]+);base64,(.+)$/i);
  if (dataUrlMatch) {
    const prefixMime = dataUrlMatch[1].toLowerCase();
    if (prefixMime !== normalizedMime) {
      return {
        ok: false,
        error: `Image data URL MIME type ("${prefixMime}") does not match declared MIME type ("${normalizedMime}").`,
        statusCode: 400,
      };
    }
    rawBase64 = dataUrlMatch[2].trim();
  }

  // Strip whitespace allowed in base64 transfers and validate strict base64 alphabet
  const compactBase64 = rawBase64.replace(/\s+/g, '');
  if (compactBase64.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compactBase64)) {
    return { ok: false, error: 'Invalid base64 image encoding.', statusCode: 400 };
  }

  // Quick pre-decode ceiling check to avoid huge allocations
  const estimatedBytes = Math.floor((compactBase64.length * 3) / 4);
  if (estimatedBytes > MAX_CAMERA_IMAGE_BYTES + 1024) {
    return {
      ok: false,
      error: `Image exceeds the maximum allowed size of ${Math.round(MAX_CAMERA_IMAGE_BYTES / (1024 * 1024))} MB.`,
      statusCode: 413,
    };
  }

  const decoded = Buffer.from(compactBase64, 'base64');
  if (decoded.length === 0) {
    return { ok: false, error: 'Decoded image payload is empty.', statusCode: 400 };
  }
  if (decoded.length > MAX_CAMERA_IMAGE_BYTES) {
    return {
      ok: false,
      error: `Image size (${(decoded.length / (1024 * 1024)).toFixed(2)} MB) exceeds the 4 MB limit.`,
      statusCode: 413,
    };
  }

  if (!matchesMagicBytes(decoded, normalizedMime)) {
    return {
      ok: false,
      error: `Image binary signature does not match valid ${normalizedMime} image data.`,
      statusCode: 400,
    };
  }

  return {
    ok: true,
    value: {
      mimeType: normalizedMime,
      base64Data: compactBase64,
      byteLength: decoded.length,
    },
  };
}

export interface ValidatedCameraAnalyzeRequest {
  image: ValidatedCameraImage;
  question: string;
  mode: LiveCameraMode;
  requestBoundingBoxes: boolean;
  consentGranted: true;
}

export function validateCameraAnalyzePayload(
  body: unknown
): CameraValidationResult<ValidatedCameraAnalyzeRequest> {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.', statusCode: 400 };
  }
  const rec = body as Record<string, unknown>;

  if (rec.consentGranted !== true) {
    return {
      ok: false,
      error: 'Explicit user consent is required before uploading a captured camera image for AI analysis.',
      statusCode: 400,
    };
  }

  const imageCheck = validateAndDecodeCameraImage({
    imageBase64: rec.imageBase64,
    mimeType: rec.mimeType,
  });
  if (!imageCheck.ok) {
    return imageCheck;
  }

  const rawQuestion = typeof rec.question === 'string' ? rec.question.trim() : '';
  if (rawQuestion.length > MAX_CAMERA_QUESTION_LENGTH) {
    return {
      ok: false,
      error: `Question must be ${MAX_CAMERA_QUESTION_LENGTH} characters or fewer.`,
      statusCode: 400,
    };
  }
  const question = rawQuestion || DEFAULT_CAMERA_QUESTION;

  const mode: LiveCameraMode = rec.mode === 'continuous' ? 'continuous' : 'capture';
  const requestBoundingBoxes = Boolean(rec.requestBoundingBoxes);

  return {
    ok: true,
    value: {
      image: imageCheck.value,
      question,
      mode,
      requestBoundingBoxes,
      consentGranted: true,
    },
  };
}

/**
 * Strictly validates normalized [ymin, xmin, ymax, xmax] coordinates on a 0..1000 scale
 * ONLY when returned directly by the vision model. Never invents or guesses boxes.
 */
export function sanitizeGroundedBoundingBox(rawBox: unknown): GroundedBoundingBox | null {
  if (!Array.isArray(rawBox) || rawBox.length !== 4) return null;
  const nums = rawBox.map((v) => (typeof v === 'number' ? v : Number(v)));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const [ymin, xmin, ymax, xmax] = nums;
  if (ymin < 0 || xmin < 0 || ymax > 1000 || xmax > 1000) return null;
  if (ymax - ymin < 4 || xmax - xmin < 4) return null;
  return {
    ymin: Math.round(ymin),
    xmin: Math.round(xmin),
    ymax: Math.round(ymax),
    xmax: Math.round(xmax),
  };
}

function sanitizeStringArray(raw: unknown, maxItems = 20): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .slice(0, maxItems);
}

/**
 * Parses actual JSON output from Gemini into a strongly-typed analysis record.
 * Never fabricates detections, bounding boxes, or confidence scores.
 */
export function parseGeminiLiveVisionResponse(
  rawText: string,
  meta: {
    analysisId: string;
    modelName: string;
    mode: LiveCameraMode;
    question: string;
    latencyMs: number;
    timestamp?: string;
  }
): LiveCameraAnalysisResult {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: Record<string, unknown> | null = null;
  try {
    const candidate = JSON.parse(cleaned);
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  if (!parsed) {
    // Graceful fallback: return the raw model text verbatim without inventing structured objects
    return {
      analysisId: meta.analysisId,
      timestamp: meta.timestamp ?? new Date().toISOString(),
      modelName: meta.modelName,
      mode: meta.mode,
      question: meta.question,
      answer: cleaned || 'Model returned an empty response.',
      sceneDescription: cleaned || 'Model returned an empty response.',
      environmentType: 'Unclassified',
      totalVisibleObjectCount: null,
      objects: [],
      spatialRelationships: [],
      obstacles: [],
      safetyHazards: [],
      robotsAndMachinery: [],
      hasGroundedBoxes: false,
      latencyMs: meta.latencyMs,
      status: 'completed',
    };
  }

  const rawObjects = Array.isArray(parsed.objects) ? parsed.objects : [];
  const objects: LiveVisionDetectedObject[] = [];
  for (const item of rawObjects.slice(0, 30)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const label = typeof obj.label === 'string' ? obj.label.trim() : '';
    if (!label) continue;
    const rawCount = typeof obj.count === 'number' ? obj.count : Number(obj.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.round(rawCount) : 1;
    const positionDescription =
      typeof obj.positionDescription === 'string' ? obj.positionDescription.trim() : '';
    const box2d = sanitizeGroundedBoundingBox(obj.box_2d);
    objects.push({
      label,
      count,
      positionDescription,
      box2d,
    });
  }

  const rawTotal =
    typeof parsed.totalVisibleObjectCount === 'number'
      ? parsed.totalVisibleObjectCount
      : Number(parsed.totalVisibleObjectCount);
  const totalVisibleObjectCount =
    Number.isFinite(rawTotal) && rawTotal >= 0
      ? Math.round(rawTotal)
      : objects.length > 0
        ? objects.reduce((acc, o) => acc + o.count, 0)
        : null;

  const answer =
    typeof parsed.answer === 'string' && parsed.answer.trim().length > 0
      ? parsed.answer.trim()
      : typeof parsed.sceneDescription === 'string' && parsed.sceneDescription.trim().length > 0
        ? parsed.sceneDescription.trim()
        : cleaned;

  const sceneDescription =
    typeof parsed.sceneDescription === 'string' && parsed.sceneDescription.trim().length > 0
      ? parsed.sceneDescription.trim()
      : answer;

  const environmentType =
    typeof parsed.environmentType === 'string' && parsed.environmentType.trim().length > 0
      ? parsed.environmentType.trim()
      : 'General environment';

  return {
    analysisId: meta.analysisId,
    timestamp: meta.timestamp ?? new Date().toISOString(),
    modelName: meta.modelName,
    mode: meta.mode,
    question: meta.question,
    answer,
    sceneDescription,
    environmentType,
    totalVisibleObjectCount,
    objects,
    spatialRelationships: sanitizeStringArray(parsed.spatialRelationships),
    obstacles: sanitizeStringArray(parsed.obstacles),
    safetyHazards: sanitizeStringArray(parsed.safetyHazards),
    robotsAndMachinery: sanitizeStringArray(parsed.robotsAndMachinery),
    hasGroundedBoxes: objects.some((o) => o.box2d !== null),
    latencyMs: meta.latencyMs,
    status: 'completed',
  };
}

export type CameraErrorKind =
  | 'permission_denied'
  | 'not_found'
  | 'in_use'
  | 'unsupported_browser'
  | 'insecure_context'
  | 'unknown';

export interface ClassifiedCameraError {
  kind: CameraErrorKind;
  title: string;
  message: string;
  recoveryHint: string;
}

/**
 * Classifies browser getUserMedia errors cleanly across Desktop Chrome/Firefox/Edge
 * and Mobile Safari / iPhone without pretending the camera is active.
 */
export function classifyCameraAccessError(err: unknown): ClassifiedCameraError {
  const name =
    err && typeof err === 'object' && 'name' in err
      ? String((err as { name?: unknown }).name ?? '')
      : '';
  const msg =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : String(err ?? '');

  if (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    /permission denied|not allowed|denied by system/i.test(msg)
  ) {
    return {
      kind: 'permission_denied',
      title: 'Camera Permission Denied',
      message: 'Browser camera access was denied. Live camera preview cannot start without permission.',
      recoveryHint:
        'Allow Camera access in your browser site settings (on iPhone Safari: Settings > Safari > Camera, or tap the aA/Website Settings icon in the address bar), or use "Upload / Take Photo" below.',
    };
  }

  if (
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError' ||
    /requested device not found|no camera|no video input/i.test(msg)
  ) {
    return {
      kind: 'not_found',
      title: 'No Camera Detected',
      message: 'No video capture device was found on this system.',
      recoveryHint:
        'Connect a webcam or open GOD-X on a phone with a camera, or use "Upload / Take Photo" below to analyze a real image with Gemini Vision.',
    };
  }

  if (
    name === 'NotReadableError' ||
    name === 'TrackStartError' ||
    name === 'AbortError' ||
    /could not start video source|in use/i.test(msg)
  ) {
    return {
      kind: 'in_use',
      title: 'Camera Busy or Unavailable',
      message: 'The camera could not be opened because another application or tab is using it.',
      recoveryHint: 'Close other apps using the camera and click Start Camera again.',
    };
  }

  if (/secure context|https/i.test(msg)) {
    return {
      kind: 'insecure_context',
      title: 'HTTPS Required for Camera',
      message: 'Browsers (including iPhone Safari) require HTTPS or localhost to access the live camera.',
      recoveryHint: 'Open this application over HTTPS to enable live camera streaming.',
    };
  }

  if (/mediaDevices|getUserMedia/i.test(msg)) {
    return {
      kind: 'unsupported_browser',
      title: 'Live Camera API Unavailable',
      message: 'This browser context does not expose navigator.mediaDevices.getUserMedia.',
      recoveryHint:
        'Use a modern browser (Safari 15+, Chrome, Edge, Firefox) over HTTPS, or use "Upload / Take Photo" below.',
    };
  }

  return {
    kind: 'unknown',
    title: 'Unable to Access Camera',
    message: msg || 'An unexpected error occurred while starting the camera.',
    recoveryHint: 'Check browser camera permissions or use "Upload / Take Photo" below.',
  };
}
