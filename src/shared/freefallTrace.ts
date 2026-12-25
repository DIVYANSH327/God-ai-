// Freefall 0.3.1 ActionTiming.clocks() in milliseconds. Total ends at dispatch.
export const clocks = [
  'observation', 'transport', 'inference', 'line', 'dispatch', 'app_response', 'feedback', 'total',
] as const;
export type Clock = typeof clocks[number];
export type Sample = Record<Clock, number | null>;
export const maxSamples = 1000;
export const maxBytes = 2 * 1024 * 1024;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sample(value: unknown): Sample {
  if (!object(value) || Object.keys(value).length !== clocks.length) throw Error('Invalid clocks');
  const result = {} as Sample;
  for (const key of clocks) {
    const ms = value[key];
    if (!Object.hasOwn(value, key) || !(ms === null ||
        (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= 86400000))) {
      throw Error('Invalid duration');
    }
    result[key] = ms;
  }
  return result;
}

// Browser boundary. Never upload prompts, commands, screenshots, file names or model replies.
export function extractTimings(text: string): Sample[] {
  if (new TextEncoder().encode(text).length > maxBytes) throw Error('Trace too large');
  const rows: Sample[] = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.length > 20001) throw Error('Too many events');
  for (const line of lines) {
    if (!line.trim()) continue;
    const record: unknown = JSON.parse(line);
    if (!object(record) || typeof record.type !== 'string') throw Error('Invalid event');
    if (record.type !== 'timing') continue;
    if (rows.length === maxSamples) throw Error('Too many timings');
    rows.push(sample(record.clocks));
  }
  if (!rows.length) throw Error('Missing timings');
  return rows;
}

export function validateTrace(body: unknown): Sample[] {
  if (!object(body) || Object.keys(body).length !== 1 || !Array.isArray(body.samples) ||
      !body.samples.length || body.samples.length > maxSamples) throw Error('Invalid samples');
  return body.samples.map(sample);
}

export interface TraceReport {
  count: number;
  metrics: { clock: Clock; observed: number; p50: number | null; p95: number | null }[];
  slowest: Clock | null;
  auditId: string;
}
