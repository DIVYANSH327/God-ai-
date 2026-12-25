import assert from 'node:assert/strict';
import test from 'node:test';
import { extractTimings, validateTrace, maxSamples, maxBytes } from './freefallTrace.ts';

const clocks = { observation: 50, transport: 80, inference: 120, dispatch: 20,
  app_response: null, feedback: null, line: 50, total: 320 };

test('Freefall strips non-timing content, Unicode BOM, Windows line endings and command metadata', () => {
  const event = { type: 'timing', command: 'private', extra: { text: 'private' }, clocks };
  const input = '\uFEFF{"type":"prompt","text":"private"}\r\n' + JSON.stringify(event) + '\r\n';
  assert.deepEqual(extractTimings(input), [clocks]);
  assert.throws(() => extractTimings(input + '{"type":'));
  assert.throws(() => extractTimings(' '.repeat(maxBytes + 1)));
  assert.throws(() => extractTimings('{"type":"prompt"}'));
});

test('Freefall rejects malformed, unbounded or text-bearing submissions independently on server', () => {
  for (const samples of [[], [null], [1], [{}], Array(maxSamples + 1).fill(clocks),
    [{ ...clocks, text: 'private' }], ...[-1, '0', NaN, true, Infinity, 86400001].map(total => [{ ...clocks, total }])]) {
    assert.throws(() => validateTrace({ samples }));
  }
  assert.throws(() => validateTrace({ samples: [clocks], uid: 'other' }));
  assert.deepEqual(validateTrace({ samples: [clocks] }), [clocks]);
});
