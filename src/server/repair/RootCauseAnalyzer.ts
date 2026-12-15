import crypto from 'node:crypto';
import type {
  DiagnosticFinding,
  DiagnosticReport,
} from '../serverAdapters/adapterTypes.ts';

export interface LogAnalysisSignals {
  earlyExitDetected: boolean;
  exitCode?: number;
  portConflictDetected: boolean;
  healthTimeoutDetected: boolean;
  missingDependencyDetected: boolean;
  invalidConfigDetected: boolean;
}

export function analyzeLogSignals(logLines: string[], healthError?: string): LogAnalysisSignals {
  const joined = `${logLines.join('\n')}\n${healthError || ''}`;
  const exitMatch = joined.match(/exited\s+prematurely\s*\(code=(\d+)/i) || joined.match(/code=(\d+),\s*signal=/i);
  const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : undefined;
  const earlyExitDetected =
    Boolean(exitCode && exitCode !== 0) ||
    /exited prematurely|UNCAUGHT EXCEPTION|FATAL STARTUP ERROR/i.test(joined);

  const portConflictDetected =
    /EADDRINUSE|already in use|port conflict/i.test(joined);

  const healthTimeoutDetected =
    /timed out|ETIMEDOUT|timeout/i.test(joined);

  const missingDependencyDetected =
    /ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|Missing packages/i.test(joined);

  const invalidConfigDetected =
    /Invalid PORT|Invalid HOST|bind config|configuration error/i.test(joined);

  return {
    earlyExitDetected,
    exitCode,
    portConflictDetected,
    healthTimeoutDetected,
    missingDependencyDetected,
    invalidConfigDetected,
  };
}

export class RootCauseAnalyzer {
  /**
   * Produces normalized, evidence-backed DiagnosticFinding[] from an adapter's
   * raw DiagnosticReport, covering:
   * 1. Service not running
   * 2. Process exits immediately
   * 3. Port conflict
   * 4. Invalid configuration
   * 5. Missing health route
   * 6. Health-check timeout
   * 7. Dependency failure
   * 8. Empty or unavailable log file
   */
  public analyze(report: DiagnosticReport): DiagnosticFinding[] {
    const findings: DiagnosticFinding[] = [];
    const seenTitles = new Set<string>();
    const pushUnique = (finding: DiagnosticFinding) => {
      if (seenTitles.has(finding.title)) return;
      seenTitles.add(finding.title);
      findings.push(finding);
    };

    const signals = analyzeLogSignals(report.logExcerpt, report.health.error);

    if (signals.earlyExitDetected) {
      pushUnique({
        id: `rca-early-exit-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'critical',
        component: 'process-lifecycle',
        title: `Server process exited immediately${signals.exitCode !== undefined ? ` (exit code ${signals.exitCode})` : ''}`,
        evidence: [
          ...report.logExcerpt.filter((l) => /exited|error|exception|fatal|crash/i.test(l)).slice(-4),
          report.health.error || 'Process terminated before passing health check.',
        ].filter(Boolean),
        probableCause:
          'Unhandled startup exception, incompatible pre-release Node loader, or fatal configuration error terminated the server immediately after spawn.',
        confidence: 0.95,
        affectedServices: [report.application],
      });
    }

    if (signals.portConflictDetected || (report.health.portListening && !report.health.healthy)) {
      pushUnique({
        id: `rca-port-conflict-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'error',
        component: 'network-port',
        title: 'Port conflict or non-GOD-X listener detected on configured port',
        evidence: [
          `Health URL: ${report.health.url}`,
          `Port listening: ${report.health.portListening}`,
          report.health.error || 'Endpoint returned non-GOD-X or unhealthy response.',
        ],
        probableCause:
          'Another local process is bound to the configured port or the server is not serving the expected /api/health contract.',
        confidence: 0.92,
        affectedServices: [report.application],
      });
    }

    if (signals.healthTimeoutDetected) {
      pushUnique({
        id: `rca-health-timeout-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'error',
        component: 'health-check',
        title: 'Health check timed out before server became ready',
        evidence: [
          `Target URL: ${report.health.url}`,
          report.health.error || 'Timed out waiting for HTTP 200 /api/health',
        ],
        probableCause:
          'Cold-boot Vite middleware or dependency loading exceeded the health timeout, or loopback traffic was intercepted by a proxy.',
        confidence: 0.9,
        affectedServices: [report.application],
      });
    }

    if (!report.inventory.healthRouteDefined && report.inventory.detectedFiles.includes('server.ts')) {
      pushUnique({
        id: `rca-missing-health-route-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'error',
        component: 'http-router',
        title: 'Missing GET /api/health route in server.ts',
        evidence: ['Static inspection of server.ts did not locate app.get("/api/health", ...).'],
        probableCause: 'The /api/health endpoint was deleted, renamed, or mounted behind authentication.',
        confidence: 0.96,
        affectedPaths: [`${report.inventory.installPath}/server.ts`],
      });
    }

    if (report.inventory.missingDependencies.length > 0 || signals.missingDependencyDetected) {
      pushUnique({
        id: `rca-dependency-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'error',
        component: 'dependencies',
        title: `Missing or broken application dependencies${report.inventory.missingDependencies.length ? ` (${report.inventory.missingDependencies.join(', ')})` : ''}`,
        evidence:
          report.inventory.missingDependencies.length > 0
            ? [`Missing packages: ${report.inventory.missingDependencies.join(', ')}`]
            : report.logExcerpt.filter((l) => /ERR_MODULE_NOT_FOUND|Cannot find/i.test(l)).slice(-3),
        probableCause: 'node_modules is incomplete or an earlier npm install was interrupted.',
        confidence: 0.96,
        affectedPaths: [`${report.inventory.installPath}/node_modules`],
      });
    }

    if (!report.inventory.configValid || signals.invalidConfigDetected) {
      pushUnique({
        id: `rca-config-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'error',
        component: 'configuration',
        title: 'Invalid server environment or bind configuration',
        evidence:
          report.inventory.configIssues.length > 0
            ? report.inventory.configIssues
            : ['Configuration error detected in runtime logs.'],
        probableCause: 'HOST, PORT, or required environment variables in .env are malformed.',
        confidence: 0.94,
        affectedPaths: [`${report.inventory.installPath}/.env`],
      });
    }

    if (!report.health.processAlive && !report.health.portListening && !signals.earlyExitDetected) {
      pushUnique({
        id: `rca-not-running-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'warning',
        component: 'service-process',
        title: 'Service is not running',
        evidence: [
          `Process alive: ${report.health.processAlive}`,
          `Port listening: ${report.health.portListening}`,
          `Probe URL: ${report.health.url}`,
        ],
        probableCause: 'The application server has not been started or was stopped.',
        confidence: 0.93,
        affectedServices: [report.application],
      });
    }

    if (!report.logAvailable) {
      pushUnique({
        id: `rca-empty-log-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'warning',
        component: 'runtime-logs',
        title: 'Runtime log file is empty or unavailable',
        evidence: ['No log lines were available from the runtime log directory.'],
        probableCause:
          'Runtime log directory is missing or prior process exited before buffered logs flushed to disk.',
        confidence: 0.88,
      });
    }

    // Preserve any adapter-specific findings (e.g., runtime warnings, Docker unavailable)
    for (const existing of report.findings) {
      if (
        existing.component === 'runtime' ||
        existing.component === 'docker-engine' ||
        existing.component === 'adapter'
      ) {
        pushUnique(existing);
      }
    }

    return findings;
  }
}
