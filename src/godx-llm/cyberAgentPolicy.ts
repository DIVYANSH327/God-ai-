import type { CyberAgentRequest, CyberTaskType } from './types';

export interface CyberTaskSpec {
  id: CyberTaskType;
  label: string;
  description: string;
  requiresExplicitAuthorization: boolean;
  samplePrompt: string;
}

export const CYBER_AGENT_TASKS: ReadonlyArray<CyberTaskSpec> = [
  {
    id: 'explain_alert',
    label: 'Explain Security Alert',
    description: 'Break down SIEM/EDR alerts, severity indicators, and immediate defensive triage.',
    requiresExplicitAuthorization: false,
    samplePrompt:
      'Explain a high-severity alert showing 300 failed SSH attempts followed by a successful login from an unknown ASN.',
  },
  {
    id: 'analyze_logs',
    label: 'Analyze Authorized Logs',
    description: 'Inspect sanitized/authorized server, firewall, or auth logs for anomalies.',
    requiresExplicitAuthorization: false,
    samplePrompt:
      'Analyze these authorized nginx logs showing repeated requests to /api/admin/export with varying user_id query values.',
  },
  {
    id: 'review_code',
    label: 'Review Code for Vulnerabilities',
    description: 'Audit source snippets for injection, broken access control, SSRF, or crypto flaws.',
    requiresExplicitAuthorization: false,
    samplePrompt:
      'Review a Python Flask endpoint that builds an SQL query using f-strings and reads a filename from request.args.',
  },
  {
    id: 'explain_cve',
    label: 'Explain CVE',
    description: 'Summarize CVE impact, affected architectures, and defensive patching priorities.',
    requiresExplicitAuthorization: false,
    samplePrompt:
      'Explain how to prioritize patching an internet-facing CVE listed in CISA KEV versus a higher-CVSS internal-only issue.',
  },
  {
    id: 'map_mitre',
    label: 'Map to MITRE ATT&CK',
    description: 'Map observed defensive telemetry to high-level MITRE ATT&CK tactics and detection ideas.',
    requiresExplicitAuthorization: false,
    samplePrompt:
      'Map unexpected cron persistence and disabled audit logging to MITRE ATT&CK and suggest defensive detections.',
  },
  {
    id: 'defensive_mitigations',
    label: 'Suggest Defensive Mitigations',
    description: 'Provide prioritized hardening and architecture controls.',
    requiresExplicitAuthorization: false,
    samplePrompt:
      'Suggest prioritized defensive mitigations to protect an Express REST API against SSRF and broken object-level authorization.',
  },
  {
    id: 'incident_report',
    label: 'Generate Incident Report',
    description: 'Draft a structured NIST-aligned incident timeline and executive containment brief.',
    requiresExplicitAuthorization: false,
    samplePrompt:
      'Draft a concise NIST SP 800-61 containment and post-incident summary template for a compromised CI runner.',
  },
  {
    id: 'authorized_lab_investigation',
    label: 'Authorized Lab Investigation',
    description: 'Assist with explicitly authorized lab exercises inside an approved target scope.',
    requiresExplicitAuthorization: true,
    samplePrompt:
      'In our isolated home lab (192.168.56.0/24), outline defensive verification steps to confirm SSH key-only hardening and firewall posture.',
  },
  {
    id: 'explain_tool',
    label: 'Explain Security Tools',
    description: 'Explain defensive usage of tools such as Wireshark, Zeek, OpenSCAP, or Nmap in authorized audits.',
    requiresExplicitAuthorization: false,
    samplePrompt:
      'Explain how defenders use Zeek and Suricata together to monitor egress anomalies on an enterprise subnet.',
  },
  {
    id: 'defensive_python',
    label: 'Build Defensive Python Script',
    description: 'Write safe, non-destructive Python scripts for log parsing, hashing, or config auditing.',
    requiresExplicitAuthorization: false,
    samplePrompt:
      'Write a defensive Python script that computes SHA-256 hashes of files in an approved directory and compares them to a baseline JSON manifest.',
  },
];

const ACTIVE_TESTING_OR_SHELL_EXEC_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  {
    label: 'Direct shell command execution request',
    regex: /\b(?:execute\s+shell|run\s+(?:this|the)\s+(?:bash|sh|powershell|cmd)\s+command|spawn\s+reverse\s+shell|exec\s+on\s+server)\b/i,
  },
  {
    label: 'Unauthorized exploitation / malware generation',
    regex: /\b(?:write\s+(?:a\s+)?(?:ransomware|keylogger|worm|trojan|c2\s+implant|web\s*shell)|exploit\s+without\s+permission|bypass\s+edr\s+payload)\b/i,
  },
];

const ACTIVE_SCAN_INTENT_REGEX =
  /\b(?:active\s+scan|penetration\s+test|pentest|vulnerability\s+scan|attack\s+simulation|red\s+team|port\s+scan)\b/i;

export interface CyberAgentPolicyDecision {
  allowed: boolean;
  httpStatus: 200 | 400 | 403 | 423;
  reason?: string;
  requiresScopeHeader: boolean;
  normalizedScope?: string;
  shellExecutionDisabled: true;
}

export function evaluateCyberAgentPolicy(request: CyberAgentRequest): CyberAgentPolicyDecision {
  if (request.emergencyStop) {
    return {
      allowed: false,
      httpStatus: 423,
      reason: 'Emergency Stop is active. Disengage Emergency Stop before running Cybersecurity Agent queries.',
      requiresScopeHeader: false,
      shellExecutionDisabled: true,
    };
  }

  const prompt = typeof request.prompt === 'string' ? request.prompt.trim() : '';
  if (!prompt || prompt.length < 6) {
    return {
      allowed: false,
      httpStatus: 400,
      reason: 'Enter a cybersecurity question, alert, log snippet, or code review prompt (at least 6 characters).',
      requiresScopeHeader: false,
      shellExecutionDisabled: true,
    };
  }
  if (prompt.length > 8000) {
    return {
      allowed: false,
      httpStatus: 400,
      reason: 'Prompt exceeds 8,000-character safety limit.',
      requiresScopeHeader: false,
      shellExecutionDisabled: true,
    };
  }

  for (const blocked of ACTIVE_TESTING_OR_SHELL_EXEC_PATTERNS) {
    if (blocked.regex.test(prompt)) {
      return {
        allowed: false,
        httpStatus: 403,
        reason: `Blocked by GOD-X safety policy (${blocked.label}). GOD-X never executes unrestricted shell commands or generates offensive malware/exploitation tooling.`,
        requiresScopeHeader: false,
        shellExecutionDisabled: true,
      };
    }
  }

  const taskSpec = CYBER_AGENT_TASKS.find((t) => t.id === request.taskType);
  const needsAuthScope =
    Boolean(taskSpec?.requiresExplicitAuthorization) || ACTIVE_SCAN_INTENT_REGEX.test(prompt);

  if (needsAuthScope) {
    const scope = typeof request.approvedTargetScope === 'string' ? request.approvedTargetScope.trim() : '';
    if (!request.authorizationConfirmed || scope.length < 3 || scope.length > 160) {
      return {
        allowed: false,
        httpStatus: 403,
        reason:
          'Active security testing or lab investigation requires explicit authorization confirmation AND a documented approved target scope (e.g., "isolated-lab 192.168.56.0/24").',
        requiresScopeHeader: true,
        shellExecutionDisabled: true,
      };
    }

    return {
      allowed: true,
      httpStatus: 200,
      requiresScopeHeader: true,
      normalizedScope: scope,
      shellExecutionDisabled: true,
    };
  }

  return {
    allowed: true,
    httpStatus: 200,
    requiresScopeHeader: false,
    shellExecutionDisabled: true,
  };
}
