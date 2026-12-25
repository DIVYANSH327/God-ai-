import type { RequestHandler } from 'express';
import { randomUUID } from 'node:crypto';
import { clocks, validateTrace, type Sample, type TraceReport } from '../shared/freefallTrace.ts';
import { recordDigitalCoreAudit } from './digitalCore/auditLedger.ts';
import type { MultiAgentAuthenticatedRequest } from './multiAgentRoutes.ts';

// Two fixed, read-only specialists. No tool grants, provider calls, or user-defined instructions.
function coverageAgent(samples: Sample[]) {
  return clocks.map(clock => ({
    clock,
    values: samples.map(row => row[clock]).filter((v): v is number => v !== null),
  }));
}

function latencyAgent(series: ReturnType<typeof coverageAgent>, count: number) {
  const metrics = series.map(({ clock, values }) => {
    values.sort((a, b) => a - b);
    const percentile = (p: number) => values[Math.ceil(values.length * p) - 1] ?? null;
    return { clock, observed: values.length, p50: percentile(0.5), p95: percentile(0.95) };
  });
  // Compare only fully sampled stages, never a partial series or the aggregate total.
  const comparable = metrics.filter(m => m.clock !== 'total' && m.observed === count);
  const ranked = comparable.sort((a, b) => b.p95! - a.p95!);
  const slowest = ranked.length >= 2 && ranked[0].p95 !== ranked[1].p95 ? ranked[0].clock : null;
  return { metrics, slowest };
}

export const freefallDiagnostics: RequestHandler = async (req: MultiAgentAuthenticatedRequest, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const uid = req.authUser?.uid;
  if (!uid) return void res.sendStatus(401);
  let samples: Sample[];
  try {
    samples = validateTrace(req.body);
  } catch {
    return void res.status(400).json({ error: 'Expected 1–1000 numeric Freefall timing records.' });
  }
  const correlationId = randomUUID();
  try {
    const series = coverageAgent(samples);
    const report = latencyAgent(series, samples.length);
    const audit = await recordDigitalCoreAudit({
      category: 'agent', eventType: 'freefall_diagnostics', severity: 'info', actor: uid,
      actorType: 'user', tenantId: uid, target: 'freefall', correlationId, outcome: 'info',
      detail: `coverage_agent and latency_agent analyzed ${samples.length} timing records`,
    });
    res.json({ count: samples.length, ...report, auditId: audit.id } satisfies TraceReport);
  } catch {
    res.status(503).json({ error: 'Diagnostics unavailable. No audited result could be returned.' });
  }
};
