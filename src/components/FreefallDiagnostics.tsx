import { apiFetch } from '../shared/apiFetch';
import { useState } from 'react';
import type { User } from 'firebase/auth';
import { extractTimings, maxBytes, type TraceReport } from '../shared/freefallTrace';

export function FreefallDiagnostics({ user }: { user: User }) {
  const [report, setReport] = useState<TraceReport>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function analyze(file: File) {
    setBusy(true);
    setReport(undefined);
    setMessage('');
    try {
      if (file.size > maxBytes) throw Error();
      const samples = extractTimings(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()));
      const response = await apiFetch('/api/agents/freefall/diagnostics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await user.getIdToken()}` },
        body: JSON.stringify({ samples }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        setMessage(response.status === 423 ? 'Emergency stop is active.' :
          `Analysis unavailable (HTTP ${response.status}). Check access, quota and service health.`);
        return;
      }
      setReport(await response.json());
    } catch {
      setMessage('Could not analyze this trace. Check the Freefall JSONL format, limits and connection.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="rounded-xl border border-white/10 bg-[#121722] p-5 text-sm text-slate-300">
      <summary className="cursor-pointer font-semibold text-white">Freefall · Coverage and latency agents</summary>
      <p className="my-3">Select an authorized session log. Only numeric timings and missing values go to GOD-X.
        No desktop access. Limit 2 MiB and 1,000 timing records.</p>
      <input aria-label="Analyze Freefall session" type="file" accept=".jsonl" disabled={busy}
        className="max-w-full file:mr-3 file:rounded-lg file:bg-cyan-300 file:px-3 file:py-2 file:text-slate-950"
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void analyze(file);
        }} />
      <p role="status">{busy ? 'Analyzing timings…' : message}</p>
      {report && <div className="mt-4 overflow-x-auto">
        <p className="text-cyan-200">{report.count} actions · {report.slowest
          ? `Highest p95 among fully measured stages: ${report.slowest}`
          : 'No unique highest p95 among comparable stages'}</p>
        <table className="my-3 w-full text-left tabular-nums">
          <thead><tr><th>Clock</th><th>Observed</th><th>Median (ms)</th><th>P95 (ms)</th></tr></thead>
          <tbody>{report.metrics.map(m => <tr key={m.clock} className="border-t border-white/10">
            <td className="py-1">{m.clock}</td><td>{m.observed}/{report.count}</td>
            <td>{m.p50 ?? '—'}</td><td>{m.p95 ?? '—'}</td>
          </tr>)}</tbody>
        </table>
        <p className="text-xs text-slate-400">Total ends at dispatch. Missing measurements are excluded.
          Small samples can be noisy. Audit record {report.auditId}</p>
      </div>}
    </details>
  );
}
