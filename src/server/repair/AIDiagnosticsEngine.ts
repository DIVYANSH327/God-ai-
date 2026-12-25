import {
  INITIAL_GODX_KNOWLEDGE_DOCS,
  defaultKnowledgeVectorAdapter,
} from '../../godx-llm/knowledgeRetrieval.ts';
import { redactSecrets } from '../../cli/redact.ts';
import {
  getServerGeminiClient,
  resolveGeminiModel,
  withGeminiTimeoutAndRetry,
} from '../geminiClient.ts';
import type {
  AutomationPolicy,
  DiagnosticReport,
  RemediationAction,
  RepairPlan,
  ServerTarget,
} from '../serverAdapters/adapterTypes.ts';
import { RepairPlanner } from './RepairPlanner.ts';
import type { RepairPolicyEngine } from './RepairPolicyEngine.ts';
import { RootCauseAnalyzer } from './RootCauseAnalyzer.ts';
import { validateRemediationActionSchema } from './repairTypes.ts';

export type AiTextGeneratorFn = (params: {
  systemInstruction: string;
  prompt: string;
}) => Promise<string>;

async function defaultGeminiTextGenerator(params: {
  systemInstruction: string;
  prompt: string;
}): Promise<string> {
  const ai = getServerGeminiClient();
  const model = resolveGeminiModel();
  const response = await withGeminiTimeoutAndRetry(
    (abortSignal) =>
      ai.models.generateContent({
        model,
        contents: params.prompt,
        config: {
          systemInstruction: params.systemInstruction,
          responseMimeType: 'application/json',
          abortSignal,
        },
      }),
    { operationName: 'repair_ai_diagnostics' }
  );
  return response.text || '';
}

/**
 * AI-Assisted Diagnostics Engine using GOD-X's Gemini server-side LLM and
 * Knowledge Retrieval Bridge (`defaultKnowledgeVectorAdapter`).
 *
 * Security invariants:
 * - Never sends credentials or unredacted logs to the LLM.
 * - Never allows the LLM to execute commands directly.
 * - Validates every AI-generated JSON action via strict schema + RepairPolicyEngine.
 * - Falls back cleanly to deterministic diagnostics whenever Gemini is unavailable.
 */
export class AIDiagnosticsEngine {
  private readonly analyzer = new RootCauseAnalyzer();
  private readonly planner = new RepairPlanner();
  private readonly generateText: AiTextGeneratorFn;

  private readonly policyEngine: RepairPolicyEngine;

  constructor(
    policyEngine: RepairPolicyEngine,
    options?: { generateText?: AiTextGeneratorFn }
  ) {
    this.policyEngine = policyEngine;
    this.generateText = options?.generateText ?? defaultGeminiTextGenerator;
  }

  public async diagnoseAndPlan(params: {
    target: ServerTarget;
    report: DiagnosticReport;
    policy: AutomationPolicy;
    enableAiEnrichment?: boolean;
  }): Promise<RepairPlan> {
    const { target, report, policy } = params;
    const findings = this.analyzer.analyze(report);

    let aiSummary: string | undefined;
    const validatedAiActions: RemediationAction[] = [];

    if (params.enableAiEnrichment !== false && findings.length > 0) {
      try {
        const queryText = findings.map((f) => `${f.title} ${f.component}`).join(' ');
        const kbHits = defaultKnowledgeVectorAdapter.search(
          queryText,
          INITIAL_GODX_KNOWLEDGE_DOCS,
          3
        );

        const sanitizedPromptPayload = {
          target: {
            id: target.id,
            platform: target.platform,
            connectionType: target.connectionType,
            allowedPaths: target.allowedPaths,
          },
          capabilities: report.capabilities,
          inventory: report.inventory,
          health: report.health,
          sanitizedLogs: report.logExcerpt.slice(-20).map((line) => redactSecrets(line)),
          findings,
          policyMode: policy.mode,
          knowledgeCitations: kbHits.map((h) => ({
            title: h.title,
            excerpt: h.excerpt,
          })),
        };

        const rawJson = await this.generateText({
          systemInstruction:
            'You are GOD-X AI Diagnostics Engine. Respond ONLY with valid JSON: {"summary": string, "actions": RemediationAction[]}. ' +
            'Allowed action types ONLY: create-directory, verify-dependency, install-dependency, repair-configuration, restore-backup, restart-service, rebuild-application, repair-permissions, run-health-check, rollback-installation. ' +
            'NEVER include command, shell, or script fields.',
          prompt: JSON.stringify(sanitizedPromptPayload),
        });

        const parsed = JSON.parse(rawJson) as { summary?: unknown; actions?: unknown };
        if (typeof parsed.summary === 'string' && parsed.summary.trim().length > 0) {
          aiSummary = redactSecrets(parsed.summary.trim().slice(0, 320));
        }
        if (Array.isArray(parsed.actions)) {
          for (const candidate of parsed.actions.slice(0, 8)) {
            const schemaRes = validateRemediationActionSchema(candidate, target.id);
            if (!schemaRes.valid) continue;
            // Verify path containment via policy engine (simulate human approval just to check structural/path safety)
            const pathCheck = this.policyEngine.evaluateAction({
              target,
              action: candidate,
              approvedByHuman: true,
              policyOverride: { ...policy, mode: 'assisted-repair', enabled: true, paused: false },
            });
            if (pathCheck.allowed) {
              validatedAiActions.push(candidate as RemediationAction);
            }
          }
        }
      } catch {
        // Deterministic fallback: external AI failure never blocks diagnostics
        aiSummary = undefined;
      }
    }

    return this.planner.buildPlan({
      target,
      report,
      findings,
      aiSummary,
      aiProposedActions: validatedAiActions,
    });
  }
}
