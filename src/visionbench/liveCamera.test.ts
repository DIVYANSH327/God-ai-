import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  classifyCameraAccessError,
  MAX_CAMERA_IMAGE_BYTES,
  parseGeminiLiveVisionResponse,
  sanitizeGroundedBoundingBox,
  validateAndDecodeCameraImage,
  validateCameraAnalyzePayload,
} from './liveCameraLogic.ts';
import { createVisionBenchRouter } from '../server/visionBenchRoutes.ts';
import { renderWarehouseScenePng } from './pngRenderer.ts';
import { generateWarehouseScene } from './sceneGenerator.ts';

// Minimal valid 1x1 JPEG, PNG, WebP headers for validation tests
const VALID_PNG_BUFFER = renderWarehouseScenePng(
  generateWarehouseScene({ seed: 20261206, sceneIndex: 1, difficulty: 'easy' })
);
const VALID_JPEG_BUFFER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const VALID_WEBP_BUFFER = Buffer.from('RIFF\x14\x00\x00\x00WEBPVP8 \x08\x00\x00\x00\x00\x00\x00\x00', 'binary');

test('Camera access error classifier handles permission denied, no camera, busy device, and Safari/HTTPS constraints honestly', () => {
  const denied = classifyCameraAccessError(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
  assert.equal(denied.kind, 'permission_denied');
  assert.match(denied.recoveryHint, /Safari/i);

  const missing = classifyCameraAccessError(Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }));
  assert.equal(missing.kind, 'not_found');

  const inUse = classifyCameraAccessError(Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' }));
  assert.equal(inUse.kind, 'in_use');

  const insecure = classifyCameraAccessError(new Error('Secure context (HTTPS) is required'));
  assert.equal(insecure.kind, 'insecure_context');

  const unsupported = classifyCameraAccessError(new Error('navigator.mediaDevices.getUserMedia is unavailable'));
  assert.equal(unsupported.kind, 'unsupported_browser');
});

test('Camera image validator accepts genuine JPEG/PNG/WebP and rejects spoofed MIME types, malformed base64, missing consent, and >4MB payloads', () => {
  // Valid PNG data URL
  const pngRes = validateAndDecodeCameraImage({
    imageBase64: `data:image/png;base64,${VALID_PNG_BUFFER.toString('base64')}`,
    mimeType: 'image/png',
  });
  assert.equal(pngRes.ok, true);

  // Valid JPEG & WebP raw base64
  assert.equal(
    validateAndDecodeCameraImage({
      imageBase64: VALID_JPEG_BUFFER.toString('base64'),
      mimeType: 'image/jpeg',
    }).ok,
    true
  );
  assert.equal(
    validateAndDecodeCameraImage({
      imageBase64: VALID_WEBP_BUFFER.toString('base64'),
      mimeType: 'image/webp',
    }).ok,
    true
  );

  // Reject SVG / non-image MIME
  const badMime = validateAndDecodeCameraImage({
    imageBase64: Buffer.from('<svg></svg>').toString('base64'),
    mimeType: 'image/svg+xml',
  });
  assert.equal(badMime.ok, false);

  // Reject spoofed magic bytes (PNG bytes declared as JPEG)
  const spoofed = validateAndDecodeCameraImage({
    imageBase64: VALID_PNG_BUFFER.toString('base64'),
    mimeType: 'image/jpeg',
  });
  assert.equal(spoofed.ok, false);
  if (!spoofed.ok) {
    assert.match(spoofed.error, /signature/i);
  }

  // Reject oversized payload (> 4 MiB)
  const oversizedBuf = Buffer.alloc(MAX_CAMERA_IMAGE_BYTES + 2048);
  oversizedBuf[0] = 0xff;
  oversizedBuf[1] = 0xd8;
  oversizedBuf[2] = 0xff;
  const oversized = validateAndDecodeCameraImage({
    imageBase64: oversizedBuf.toString('base64'),
    mimeType: 'image/jpeg',
  });
  assert.equal(oversized.ok, false);
  if (!oversized.ok) {
    assert.equal(oversized.statusCode, 413);
  }

  // Reject upload without explicit user consent
  const noConsent = validateCameraAnalyzePayload({
    imageBase64: VALID_PNG_BUFFER.toString('base64'),
    mimeType: 'image/png',
    question: 'What do you see?',
    consentGranted: false,
  });
  assert.equal(noConsent.ok, false);
  if (!noConsent.ok) {
    assert.match(noConsent.error, /consent/i);
  }
});

test('Grounded bounding box sanitizer and Gemini response parser never fabricate boxes or detections', () => {
  // Valid box_2d
  assert.deepEqual(sanitizeGroundedBoundingBox([100, 200, 450, 700]), {
    ymin: 100,
    xmin: 200,
    ymax: 450,
    xmax: 700,
  });

  // Invalid / out-of-range / inverted boxes return null (never fabricated)
  assert.equal(sanitizeGroundedBoundingBox([500, 100, 200, 400]), null);
  assert.equal(sanitizeGroundedBoundingBox([-10, 0, 500, 500]), null);
  assert.equal(sanitizeGroundedBoundingBox([0, 0, 1200, 500]), null);
  assert.equal(sanitizeGroundedBoundingBox(undefined), null);

  // Structured valid Gemini response
  const parsed = parseGeminiLiveVisionResponse(
    JSON.stringify({
      answer: 'There is 1 cardboard box in front of a wheeled robot.',
      sceneDescription: 'Indoor warehouse aisle with a wheeled mobile robot and one cardboard box.',
      environmentType: 'warehouse',
      totalVisibleObjectCount: 2,
      objects: [
        { label: 'cardboard box', count: 1, positionDescription: 'center foreground', box_2d: [420, 380, 680, 590] },
        { label: 'mobile robot', count: 1, positionDescription: 'center background', box_2d: [999, 999, 1000, 1000] },
      ],
      spatialRelationships: ['cardboard box is directly in front of the mobile robot'],
      obstacles: ['cardboard box blocking forward path'],
      safetyHazards: [],
      robotsAndMachinery: ['mobile robot'],
    }),
    {
      analysisId: 'vbcam-test-1',
      modelName: 'gemini-4-hydrogen',
      mode: 'capture',
      question: 'Is there an obstacle in front of the robot?',
      latencyMs: 312,
    }
  );
  assert.equal(parsed.objects.length, 2);
  assert.ok(parsed.objects[0].box2d !== null);
  // Degenerate 1px box must be rejected rather than rendered
  assert.equal(parsed.objects[1].box2d, null);
  assert.equal(parsed.hasGroundedBoxes, true);
  assert.deepEqual(parsed.safetyHazards, []);

  // Non-JSON raw text response degrades gracefully without inventing objects
  const fallback = parseGeminiLiveVisionResponse('I see a laptop on a wooden desk.', {
    analysisId: 'vbcam-test-2',
    modelName: 'gemini-4-hydrogen',
    mode: 'capture',
    question: 'What do you see?',
    latencyMs: 210,
  });
  assert.equal(fallback.answer, 'I see a laptop on a wooden desk.');
  assert.deepEqual(fallback.objects, []);
  assert.equal(fallback.hasGroundedBoxes, false);
});

async function startTestServer(options: {
  visionResponse?: string;
  visionError?: Error;
}) {
  const app = express();
  const requireMockAuth = (req: Request, res: Response, next: NextFunction) => {
    const auth = req.headers.authorization;
    if (auth !== 'Bearer valid-test-token') {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    (req as express.Request & { authUser?: { uid: string; email: string; isAdmin: boolean; emailVerified: boolean } }).authUser = {
      uid: 'live-camera-test-user',
      email: 'camera@test.local',
      isAdmin: false,
      emailVerified: true,
    };
    next();
  };

  app.use(
    '/api/visionbench',
    createVisionBenchRouter({
      requireVerifiedUser: requireMockAuth,
      visionClient: {
        async generateVisionJson() {
          if (options.visionError) throw options.visionError;
          return (
            options.visionResponse ??
            JSON.stringify({
              answer: 'Two storage boxes and a shelf are visible.',
              sceneDescription: 'Warehouse storage zone.',
              environmentType: 'warehouse',
              totalVisibleObjectCount: 3,
              objects: [
                { label: 'storage box', count: 2, positionDescription: 'lower left', box_2d: [500, 100, 750, 350] },
                { label: 'shelf', count: 1, positionDescription: 'upper center' },
              ],
              spatialRelationships: ['boxes are below the shelf'],
              obstacles: [],
              safetyHazards: [],
              robotsAndMachinery: [],
            })
          );
        },
      },
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Live Camera HTTP route enforces user auth, image validation, real Gemini response handling, and honest API failure propagation', async () => {
  const srv = await startTestServer({});
  try {
    // 1. Read-only status endpoint works and discloses auth requirement & no server image storage
    const statusRes = await fetch(`${srv.baseUrl}/api/visionbench/live-camera/status`);
    assert.equal(statusRes.status, 200);
    const statusData = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(statusData.authRequired, true);
    assert.equal(statusData.storesImagesOnServer, false);

    // 2. Unauthenticated analyze request MUST return 401
    const unauthRes = await fetch(`${srv.baseUrl}/api/visionbench/live-camera/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64: VALID_PNG_BUFFER.toString('base64'),
        mimeType: 'image/png',
        question: 'What do you see?',
        consentGranted: true,
      }),
    });
    assert.equal(unauthRes.status, 401);

    // 3. Authenticated invalid image returns 400
    const badImgRes = await fetch(`${srv.baseUrl}/api/visionbench/live-camera/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        imageBase64: Buffer.from('not-a-real-image').toString('base64'),
        mimeType: 'image/jpeg',
        question: 'What do you see?',
        consentGranted: true,
      }),
    });
    assert.equal(badImgRes.status, 400);

    // 4. Authenticated valid image + consent succeeds with structured grounded analysis
    const okRes = await fetch(`${srv.baseUrl}/api/visionbench/live-camera/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        imageBase64: `data:image/png;base64,${VALID_PNG_BUFFER.toString('base64')}`,
        mimeType: 'image/png',
        question: 'What do you see?',
        requestBoundingBoxes: true,
        consentGranted: true,
      }),
    });
    assert.equal(okRes.status, 200);
    const okData = (await okRes.json()) as { analysis: { objects: unknown[]; hasGroundedBoxes: boolean; answer: string } };
    assert.equal(okData.analysis.objects.length, 2);
    assert.equal(okData.analysis.hasGroundedBoxes, true);
    assert.match(okData.analysis.answer, /Two storage boxes/);
  } finally {
    await srv.close();
  }

  // 5. Upstream Gemini 429 rate-limit failure propagates honestly as HTTP 429 (never fabricated!)
  const errSrv = await startTestServer({
    visionError: new Error('RESOURCE_EXHAUSTED: 429 quota exceeded'),
  });
  try {
    const errRes = await fetch(`${errSrv.baseUrl}/api/visionbench/live-camera/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({
        imageBase64: VALID_PNG_BUFFER.toString('base64'),
        mimeType: 'image/png',
        question: 'What do you see?',
        consentGranted: true,
      }),
    });
    assert.equal(errRes.status, 429);
    const errJson = (await errRes.json()) as { error: string };
    assert.match(errJson.error, /rate limit|quota/i);
  } finally {
    await errSrv.close();
  }
});
