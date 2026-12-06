import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeActiveElapsedMs,
  formatSessionDuration,
  MAX_TICK_DELTA_SECONDS,
} from './sessionDuration';

test('formatSessionDuration formats seconds, minutes, and hours as HH:MM:SS', () => {
  assert.equal(formatSessionDuration(0), '00:00:00');
  assert.equal(formatSessionDuration(7), '00:00:07');
  assert.equal(formatSessionDuration(65), '00:01:05');
  assert.equal(formatSessionDuration(3661), '01:01:01');
  assert.equal(formatSessionDuration(360000), '100:00:00');
});

test('formatSessionDuration clamps invalid, fractional, and negative values safely', () => {
  assert.equal(formatSessionDuration(-12), '00:00:00');
  assert.equal(formatSessionDuration(Number.NaN), '00:00:00');
  assert.equal(formatSessionDuration(Number.POSITIVE_INFINITY), '00:00:00');
  assert.equal(formatSessionDuration(59.9), '00:00:59');
});

test('computeActiveElapsedMs counts only visible active time and clamps sleep gaps', () => {
  assert.equal(computeActiveElapsedMs(1000, 2000, true), 1000);
  assert.equal(computeActiveElapsedMs(1000, 2000, false), 0);
  assert.equal(computeActiveElapsedMs(5000, 4000, true), 0);
  assert.equal(
    computeActiveElapsedMs(1000, 1000 + 60_000, true),
    MAX_TICK_DELTA_SECONDS * 1000
  );
});
