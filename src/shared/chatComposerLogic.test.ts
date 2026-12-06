import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VISION_QUICK_ACTIONS,
  buildInlineVisionRequestPayload,
  canSubmitComposer,
  classifyInlineVisionFailure,
  extractVerifiedVisualObservations,
  formatVisionAnalysisAsMarkdown,
  validateChatImageFile,
  type ChatImageAttachment,
} from './chatComposerLogic';
import type { LiveCameraAnalysisResult } from '../visionbench/liveCameraLogic';

test('validateChatImageFile accepts valid JPEG/PNG/WebP within 4 MB and rejects unsupported/oversized files', () => {
  assert.deepEqual(validateChatImageFile({ type: 'image/jpeg', size: 120_000 }), {
    valid: true,
    mimeType: 'image/jpeg',
  });
  assert.deepEqual(validateChatImageFile({ type: 'image/png', size: 42_000 }), {
    valid: true,
    mimeType: 'image/png',
  });
  assert.deepEqual(validateChatImageFile({ type: 'image/webp', size: 64_000 }), {
    valid: true,
    mimeType: 'image/webp',
  });
  assert.equal(validateChatImageFile({ type: 'image/gif', size: 10_000 }).valid, false);
  assert.equal(validateChatImageFile({ type: 'image/png', size: 5 * 1024 * 1024 }).valid, false);
  assert.equal(validateChatImageFile({ type: 'image/webp', size: 0 }).valid, false);
});

test('canSubmitComposer enforces streaming, emergency stop, and non-empty prompt or attachment', () => {
  assert.equal(
    canSubmitComposer({ text: '', hasAttachment: false, isStreaming: false, emergencyStop: false }),
    false
  );
  assert.equal(
    canSubmitComposer({ text: 'Hello', hasAttachment: false, isStreaming: false, emergencyStop: false }),
    true
  );
  assert.equal(
    canSubmitComposer({ text: '', hasAttachment: true, isStreaming: false, emergencyStop: false }),
    true
  );
  assert.equal(
    canSubmitComposer({ text: 'Hello', hasAttachment: false, isStreaming: true, emergencyStop: false }),
    false
  );
  assert.equal(
    canSubmitComposer({ text: 'Hello', hasAttachment: true, isStreaming: false, emergencyStop: true }),
    false
  );
});

test('VISION_QUICK_ACTIONS exposes the 6 concise optional prompts', () => {
  assert.deepEqual([...VISION_QUICK_ACTIONS], [
    'Describe this image',
    'Identify objects',
    'Count objects',
    'Explain the scene',
    'Detect possible obstacles',
    'Read visible text',
  ]);
});

test('buildInlineVisionRequestPayload builds authenticated capture payload without inventing bounding boxes', () => {
  const attachment: ChatImageAttachment = {
    dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    mimeType: 'image/jpeg',
    fileName: 'warehouse.jpg',
    byteLength: 1024,
    width: 640,
    height: 480,
    source: 'camera',
  };

  const payload = buildInlineVisionRequestPayload(
    attachment,
    '  Is there an obstacle in front of the robot?  '
  );
  assert.equal(payload.imageBase64, attachment.dataUrl);
  assert.equal(payload.mimeType, 'image/jpeg');
  assert.equal(payload.question, 'Is there an obstacle in front of the robot?');
  assert.equal(payload.mode, 'capture');
  assert.equal(payload.requestBoundingBoxes, false);
  assert.equal(payload.consentGranted, true);

  const defaultPayload = buildInlineVisionRequestPayload(attachment, '   ');
  assert.match(defaultPayload.question, /Describe this image/);
});

test('extractVerifiedVisualObservations returns only verified Gemini fields without fabricating boxes or confidence', () => {
  const sample: LiveCameraAnalysisResult = {
    analysisId: 'live_test_2',
    timestamp: '2026-12-05T10:30:00.000Z',
    modelName: 'gemini-4-hydrogen',
    mode: 'capture',
    question: 'Is there an obstacle in front of the robot?',
    answer: 'Yes, a wooden pallet blocks the aisle directly ahead of the mobile robot.',
    sceneDescription: 'Warehouse storage aisle with shelving racks on both sides.',
    environmentType: 'warehouse',
    totalVisibleObjectCount: 3,
    objects: [
      { label: 'Mobile robot', count: 1, positionDescription: 'foreground center', box2d: null },
      { label: 'Wooden pallet', count: 2, positionDescription: 'midground aisle', box2d: null },
    ],
    spatialRelationships: ['Wooden pallet sits directly in front of the mobile robot'],
    obstacles: ['Wooden pallet blocking forward robot travel path'],
    safetyHazards: ['Clear aisle before resuming autonomous navigation'],
    robotsAndMachinery: ['Autonomous mobile robot'],
    hasGroundedBoxes: false,
    latencyMs: 710,
    status: 'completed',
  };

  const summary = extractVerifiedVisualObservations(sample);
  assert.equal(summary.answer, sample.answer);
  assert.equal(summary.sceneOverview, sample.sceneDescription);
  assert.equal(summary.totalVisibleObjectCount, 3);
  assert.equal(summary.modelName, 'gemini-4-hydrogen');
  assert.equal(summary.groups.length, 5);
  assert.equal(summary.groups[0].title, 'Observed Objects');
  assert.deepEqual(summary.groups[0].items, [
    'Mobile robot — foreground center',
    'Wooden pallet (×2) — midground aisle',
  ]);
  assert.equal(summary.groups[2].title, 'Possible Obstacles');

  // Empty observations produce zero fabricated groups
  const minimal: LiveCameraAnalysisResult = {
    ...sample,
    sceneDescription: sample.answer,
    environmentType: 'Unclassified',
    totalVisibleObjectCount: null,
    objects: [],
    spatialRelationships: [],
    obstacles: [],
    safetyHazards: [],
    robotsAndMachinery: [],
  };
  const minimalSummary = extractVerifiedVisualObservations(minimal);
  assert.equal(minimalSummary.sceneOverview, null);
  assert.equal(minimalSummary.environmentType, null);
  assert.equal(minimalSummary.totalVisibleObjectCount, null);
  assert.equal(minimalSummary.groups.length, 0);
});

test('classifyInlineVisionFailure honestly classifies 401, 413, 429, 503, and generic API failures', () => {
  assert.match(classifyInlineVisionFailure(401), /Sign in with Google/i);
  assert.match(classifyInlineVisionFailure(413), /4 MB/i);
  assert.match(classifyInlineVisionFailure(429), /rate limit/i);
  assert.match(classifyInlineVisionFailure(503), /GEMINI_API_KEY/i);
  assert.equal(
    classifyInlineVisionFailure(500, 'Upstream vision timeout'),
    'Upstream vision timeout'
  );
});

test('formatVisionAnalysisAsMarkdown formats genuine Gemini output cleanly without fabricating fields', () => {
  const sample: LiveCameraAnalysisResult = {
    analysisId: 'live_test_1',
    timestamp: '2026-12-05T10:00:00.000Z',
    modelName: 'gemini-4-hydrogen',
    mode: 'capture',
    question: 'What do you see?',
    answer: 'Two cardboard boxes sit beside a metal shelf.',
    sceneDescription: 'Indoor warehouse aisle with concrete flooring.',
    environmentType: 'warehouse',
    totalVisibleObjectCount: 2,
    objects: [
      { label: 'Cardboard box', count: 2, positionDescription: 'center-left', box2d: null },
    ],
    spatialRelationships: ['Boxes are positioned left of the shelving rack'],
    obstacles: ['Pallet jack partially blocking aisle'],
    safetyHazards: ['Keep walkway clear for mobile robots'],
    robotsAndMachinery: ['Autonomous mobile robot near dock'],
    hasGroundedBoxes: false,
    latencyMs: 840,
    status: 'completed',
  };

  const md = formatVisionAnalysisAsMarkdown(sample, 'What do you see?');
  assert.match(md, /Two cardboard boxes sit beside a metal shelf\./);
  assert.match(md, /### Observed Objects/);
  assert.match(md, /\*\*Cardboard box\*\* \(×2\) — center-left/);
  assert.match(md, /### Obstacles/);
  assert.match(md, /### Robots & Machinery/);
  assert.match(md, /### Safety Observations/);
});
