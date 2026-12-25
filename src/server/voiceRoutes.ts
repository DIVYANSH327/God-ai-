import express, { type NextFunction, type Request, type Response } from 'express';
import {
  Type,
  type Content,
  type FunctionDeclaration,
} from '@google/genai';
import { GOD_CORE_VERSION } from '../shared/godCoreLogic.ts';
import {
  formatSafeGeminiError,
  getServerGeminiClient,
  isGeminiConfigured,
  resolveGeminiModel,
  withGeminiTimeoutAndRetry,
} from './geminiClient.ts';
import {
  DEFAULT_GOD_VOICE,
  GOD_FIRST_GREETING,
  GOD_VOICE_DELIVERY_STYLE_EN,
  GOD_VOICE_DELIVERY_STYLE_HI,
  VOICE_ENGINE_VERSION,
  buildGodVoiceSystemInstruction,
  detectSpokenLanguage,
  type GeminiVoiceName,
  type VoiceLanguageMode,
} from '../shared/voiceLogic.ts';
import {
  analyzePublicServerInfrastructure,
  searchPublicCveIntelligence,
} from './griConnectors.ts';
import { getSentinelOverviewForUser } from '../db/sentinelRepository.ts';
import {
  getActiveMissionsForUser,
  runGodCommanderMission,
} from './multiAgentOrchestrator.ts';
import {
  FUTURE_EXTERNAL_CONNECTORS,
  NATIVE_SPECIALIST_AGENTS,
} from '../shared/multiAgentLogic.ts';
import {
  createOperationRateLimiter,
  type OperationRateLimitConsumer,
} from './authMiddleware.ts';
import { getQuantumShield } from './quantumShieldCrypto.ts';
import {
  createEmergencyStopGuard,
  defaultEmergencyStopStore,
  type EmergencyStopPolicyStore,
} from '../db/securityPolicyRepository.ts';

export interface VoiceAuthenticatedRequest extends Request {
  authUser?: {
    uid: string;
    email?: string;
  };
}

// Use centralized server-side Gemini client; speechMetadata/speechConfig require v1beta on @google/genai >= 3.0.0

const VALID_VOICE_NAMES = new Set<GeminiVoiceName>(['Kore', 'Zephyr', 'Fenrir', 'Charon', 'Puck']);

const VOICE_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_sentinel_fleet_status',
    description:
      'Retrieve real enrolled Sentinel servers, online/offline status, recent telemetry counts, and open security incidents for the signed-in operator.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        includeEventsSummary: {
          type: Type.BOOLEAN,
          description: 'Whether to include recent high-severity event summaries.',
        },
      },
    },
  },
  {
    name: 'inspect_public_server',
    description:
      'Inspect a public domain or hostname using live public DNS and Certificate Transparency logs.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        hostname: {
          type: Type.STRING,
          description: 'Public domain or hostname, e.g. cloudflare.com or github.com',
        },
      },
      required: ['hostname'],
    },
  },
  {
    name: 'search_cve_intelligence',
    description:
      'Search live CISA KEV and NVD CVE vulnerability advisories for a software vendor, product, or CVE ID.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Vendor, software product, or CVE identifier (e.g. nginx, openssh, CVE-2024-3094).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'delegate_to_god_commander',
    description:
      'Delegate a research, security log analysis, incident investigation, code review, or multi-specialist task to the GOD-X v0.8 Multi-Agent Engine (GOD Commander) and return actual specialist results and verified evidence counts.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        objective: {
          type: Type.STRING,
          description: 'The clear research, security, code review, or investigation objective to delegate.',
        },
        preferredAgentId: {
          type: Type.STRING,
          description:
            'Optional specialist agent ID such as research_agent, security_agent, code_agent, network_agent, evidence_agent, planning_agent, or reporting_agent.',
        },
        targetScope: {
          type: Type.STRING,
          description: 'Optional public domain or target identifier explicitly named by the user.',
        },
        suppliedArtifact: {
          type: Type.STRING,
          description: 'Optional logs, code snippet, or telemetry text supplied by the user.',
        },
      },
      required: ['objective'],
    },
  },
  {
    name: 'get_agent_engine_status',
    description:
      'Retrieve real status of the GOD-X v0.8 native specialist agents, recent/active missions, completed/failed task counts, and future external connector states (Kali Linux, ARTEX, Cloud Research Nodes).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        includeRecentMissions: {
          type: Type.BOOLEAN,
          description: 'Include summary of recent multi-agent missions for the user.',
        },
      },
    },
  },
];

export interface VoiceRouterOptions {
  emergencyStopStore?: EmergencyStopPolicyStore;
  consumeRateLimit?: OperationRateLimitConsumer;
}

const defaultVoiceRateLimitConsumer: OperationRateLimitConsumer = (params) =>
  getQuantumShield().getStateStore().rateLimits.consume(params);

export function createVoiceRouter(
  requireVerifiedFirebaseUser: (
    req: VoiceAuthenticatedRequest,
    res: Response,
    next: NextFunction
  ) => Promise<void>,
  options?: VoiceRouterOptions
): express.Router {
  const router = express.Router();
  const consumeRateLimit = options?.consumeRateLimit ?? defaultVoiceRateLimitConsumer;
  const enforceEmergencyStop = createEmergencyStopGuard({
    store: options?.emergencyStopStore ?? defaultEmergencyStopStore,
    actionLabel: 'GOD Voice',
  });
  const voiceConverseRateLimit = createOperationRateLimiter({
    operation: 'voice_converse',
    maxRequests: 20,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });
  const voiceTranscribeRateLimit = createOperationRateLimiter({
    operation: 'voice_transcribe',
    maxRequests: 15,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });
  const voiceSpeakRateLimit = createOperationRateLimiter({
    operation: 'voice_speak',
    maxRequests: 20,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });

  // Allow up to 4MB audio upload on /transcribe specifically, 512KB for other voice routes
  router.use('/transcribe', express.json({ limit: '4mb' }));
  router.use(express.json({ limit: '512kb' }));

  // GET /api/voice/status — non-sensitive capability report
  router.get('/status', (_req: Request, res: Response) => {
    const geminiConfigured = isGeminiConfigured();
    const chatModel = resolveGeminiModel();
    res.json({
      version: VOICE_ENGINE_VERSION,
      geminiConfigured,
      chatModel,
      ttsModel: 'gemini-3.8-flash-lite-tts',
      transcribeModel: 'gemini-3.5-transcribe',
      defaultVoice: DEFAULT_GOD_VOICE,
      firstGreeting: GOD_FIRST_GREETING,
      supportedLanguages: ['auto', 'en-US', 'hi-IN'],
      pipelineMode: 'secure_stt_gemini_tools_tts',
    });
  });

  // POST /api/voice/converse — Gemini conversation + real GOD tool calling
  router.post(
    '/converse',
    requireVerifiedFirebaseUser,
    enforceEmergencyStop,
    voiceConverseRateLimit,
    async (req: VoiceAuthenticatedRequest, res: Response) => {

      const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!rawText || rawText.length > 2000) {
        res.status(400).json({ error: 'Spoken input must be between 1 and 2000 characters.' });
        return;
      }

      const langPref: VoiceLanguageMode =
        req.body?.language === 'hi-IN' || req.body?.language === 'en-US'
          ? req.body.language
          : 'auto';
      const detectedLang = detectSpokenLanguage(rawText, langPref);
      const uid = req.authUser!.uid;

      const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];
      const contents: Content[] = [];
      for (const turn of rawHistory) {
        if (
          turn &&
          typeof turn === 'object' &&
          (turn.role === 'user' || turn.role === 'assistant') &&
          typeof turn.text === 'string' &&
          turn.text.trim()
        ) {
          contents.push({
            role: turn.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: turn.text.trim().slice(0, 2000) }],
          });
        }
      }
      contents.push({ role: 'user', parts: [{ text: rawText }] });

      const chatModel = resolveGeminiModel();
      try {
        const ai = getServerGeminiClient();
        const hasGreeted = contents.length > 1;
        const systemInstruction = buildGodVoiceSystemInstruction(detectedLang, { hasGreeted });
        const tools = [{ functionDeclarations: VOICE_TOOL_DECLARATIONS }];

        const firstResp = await withGeminiTimeoutAndRetry(
          () =>
            ai.models.generateContent({
              model: chatModel,
              contents,
              config: {
                systemInstruction,
                tools,
              },
            }),
          { operationName: 'voice_converse_turn1' }
        );

        const toolsUsed: Array<{ name: string; summary: string }> = [];
        const fnCalls = firstResp.functionCalls;

        if (fnCalls && fnCalls.length > 0 && firstResp.candidates?.[0]?.content) {
          const responseParts: Array<{
            functionResponse: { id?: string; name: string; response: Record<string, unknown> };
          }> = [];

          for (const call of fnCalls.slice(0, 3)) {
            const callName = call.name || '';
            const callArgs = (call.args || {}) as Record<string, unknown>;
            try {
              if (callName === 'get_sentinel_fleet_status') {
                const overview = await getSentinelOverviewForUser(uid);
                const summaryObj = {
                  totalAgents: overview.agents.length,
                  onlineAgents: overview.agents.filter((a) => a.status === 'online').length,
                  openIncidents: overview.incidents.filter((i) => i.status !== 'resolved').length,
                  recentEventsCount: overview.events.length,
                  agents: overview.agents.slice(0, 8).map((a) => ({
                    hostname: a.hostname,
                    status: a.status,
                    region: a.region,
                    cpuPercent: a.cpuPercent,
                    ramPercent: a.ramPercent,
                  })),
                };
                toolsUsed.push({
                  name: 'Sentinel Fleet Status',
                  summary: `${summaryObj.onlineAgents}/${summaryObj.totalAgents} online · ${summaryObj.openIncidents} open incidents`,
                });
                responseParts.push({
                  functionResponse: { id: call.id, name: callName, response: summaryObj },
                });
              } else if (callName === 'inspect_public_server') {
                const hostname = String(callArgs.hostname || '').trim();
                const intel = await analyzePublicServerInfrastructure(hostname);
                const dnsCount =
                  intel.aRecords.length +
                  intel.aaaaRecords.length +
                  intel.mxRecords.length +
                  intel.nsRecords.length +
                  intel.txtRecords.length;
                toolsUsed.push({
                  name: 'Server Intel',
                  summary: `Inspected ${intel.hostname} (${dnsCount} DNS records, ${intel.certEntries.length} CT entries)`,
                });
                responseParts.push({
                  functionResponse: {
                    id: call.id,
                    name: callName,
                    response: {
                      hostname: intel.hostname,
                      inferredInfrastructure: intel.inferredInfrastructure,
                      dnsCount,
                      ctCount: intel.certEntries.length,
                      summary: intel.architectureSummary.slice(0, 900),
                    },
                  },
                });
              } else if (callName === 'search_cve_intelligence') {
                const query = String(callArgs.query || '').trim();
                const cveRes = await searchPublicCveIntelligence(query);
                toolsUsed.push({
                  name: 'CVE Security Research',
                  summary: `Queried "${query}" (${cveRes.advisories.length} advisories)`,
                });
                responseParts.push({
                  functionResponse: {
                    id: call.id,
                    name: callName,
                    response: {
                      query,
                      advisoryCount: cveRes.advisories.length,
                      topAdvisories: cveRes.advisories.slice(0, 4).map((a) => ({
                        cveId: a.cveId,
                        severity: a.severity,
                        cisaKev: a.cisaKev,
                        title: a.title,
                      })),
                    },
                  },
                });
              } else if (callName === 'delegate_to_god_commander') {
                const objective = String(callArgs.objective || rawText).trim();
                const preferredAgentId =
                  typeof callArgs.preferredAgentId === 'string' && callArgs.preferredAgentId.trim()
                    ? [callArgs.preferredAgentId.trim()]
                    : undefined;
                const targetScope =
                  typeof callArgs.targetScope === 'string' ? callArgs.targetScope.trim() : '';
                const suppliedArtifact =
                  typeof callArgs.suppliedArtifact === 'string'
                    ? callArgs.suppliedArtifact.trim()
                    : '';

                const mission = await runGodCommanderMission({
                  userId: uid,
                  objective,
                  targetScope,
                  authorizedScopeConfirmed: false,
                  suppliedArtifact,
                  suppliedArtifactKind: suppliedArtifact ? 'logs' : undefined,
                  preferredAgentIds: preferredAgentId,
                  emergencyStop: false,
                });

                toolsUsed.push({
                  name: 'GOD Commander Multi-Agent Engine',
                  summary: `${mission.status} · ${mission.outputs.length} specialist task(s) · ${mission.verifiedFactsCount} verified evidence`,
                });
                responseParts.push({
                  functionResponse: {
                    id: call.id,
                    name: callName,
                    response: {
                      missionId: mission.id,
                      status: mission.status,
                      selectedAgents: mission.selectedAgents,
                      verifiedFactsCount: mission.verifiedFactsCount,
                      hypothesesCount: mission.hypothesesCount,
                      contradictionsCount: mission.contradictionsCount,
                      overallConfidence: mission.overallConfidence,
                      executiveSummary: mission.executiveSummary,
                      unifiedAnswer: mission.unifiedAnswer.slice(0, 1800),
                      agentStatuses: mission.outputs.map((o) => ({
                        agent: o.agentName,
                        status: o.status,
                        confidenceScore: o.confidenceScore,
                        verifiedEvidenceCount: o.verifiedEvidence.length,
                      })),
                    },
                  },
                });
              } else if (callName === 'get_agent_engine_status') {
                const recent = getActiveMissionsForUser(uid);
                const statusPayload = {
                  nativeAgentsCount: NATIVE_SPECIALIST_AGENTS.length,
                  nativeAgents: NATIVE_SPECIALIST_AGENTS.map((a) => ({
                    id: a.id,
                    name: a.name,
                    tier: a.milestoneTier,
                  })),
                  recentMissionsCount: recent.length,
                  recentMissions: recent.slice(0, 5).map((m) => ({
                    id: m.id,
                    objective: m.objective.slice(0, 120),
                    status: m.status,
                    selectedAgents: m.selectedAgents,
                    verifiedFactsCount: m.verifiedFactsCount,
                  })),
                  externalConnectors: FUTURE_EXTERNAL_CONNECTORS.map((c) => ({
                    id: c.id,
                    name: c.name,
                    status: c.defaultStatus,
                  })),
                };
                toolsUsed.push({
                  name: 'Agent Engine Status',
                  summary: `${statusPayload.nativeAgentsCount} native agents · ${statusPayload.recentMissionsCount} recent mission(s)`,
                });
                responseParts.push({
                  functionResponse: {
                    id: call.id,
                    name: callName,
                    response: statusPayload,
                  },
                });
              } else {
                responseParts.push({
                  functionResponse: {
                    id: call.id,
                    name: callName,
                    response: { error: `Unknown tool "${callName}"` },
                  },
                });
              }
            } catch (toolErr) {
              const errMsg = toolErr instanceof Error ? toolErr.message : 'Tool call failed.';
              toolsUsed.push({ name: callName, summary: `Unavailable: ${errMsg.slice(0, 90)}` });
              responseParts.push({
                functionResponse: {
                  id: call.id,
                  name: callName,
                  response: { error: errMsg },
                },
              });
            }
          }

          const secondResp = await withGeminiTimeoutAndRetry(
            () =>
              ai.models.generateContent({
                model: chatModel,
                contents: [
                  ...contents,
                  firstResp.candidates![0].content!,
                  {
                    role: 'user',
                    parts: responseParts,
                  },
                ],
                config: {
                  systemInstruction,
                  tools,
                },
              }),
            { operationName: 'voice_converse_turn2' }
          );

          const replyText = (secondResp.text || '').trim();
          res.json({
            ok: true,
            reply:
              replyText ||
              'I completed the live lookup, but no spoken summary was returned. Please ask again.',
            language: detectSpokenLanguage(replyText || rawText, langPref),
            modelUsed: chatModel,
            godVersion: GOD_CORE_VERSION,
            toolsUsed,
          });
          return;
        }

        const directText = (firstResp.text || '').trim();
        res.json({
          ok: true,
          reply: directText || 'I heard you clearly, please say that again.',
          language: detectSpokenLanguage(directText || rawText, langPref),
          modelUsed: chatModel,
          godVersion: GOD_CORE_VERSION,
          toolsUsed,
        });
      } catch (err) {
        const msg = formatSafeGeminiError(err, chatModel);
        res.status(502).json({ error: msg });
      }
    }
  );

  // POST /api/voice/transcribe — Gemini audio transcription (English & Hindi)
  router.post(
    '/transcribe',
    requireVerifiedFirebaseUser,
    enforceEmergencyStop,
    voiceTranscribeRateLimit,
    async (req: VoiceAuthenticatedRequest, res: Response) => {
      const audioBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64.trim() : '';
      const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim() : 'audio/webm';
      const allowedMimes = ['audio/webm', 'audio/mp4', 'audio/wav', 'audio/ogg', 'audio/mpeg'];
      const cleanMime = allowedMimes.find((m) => mimeType.startsWith(m)) || 'audio/webm';

      if (!audioBase64 || audioBase64.length > 3_500_000) {
        res.status(400).json({ error: 'Provide valid base64 audio data under 2.5 MB.' });
        return;
      }

      try {
        const ai = getServerGeminiClient();
        const resp = await withGeminiTimeoutAndRetry(
          () =>
            ai.models.generateContent({
              model: 'gemini-3.5-transcribe',
              contents: {
                parts: [
                  {
                    inlineData: {
                      mimeType: cleanMime,
                      data: audioBase64,
                    },
                  },
                  {
                    text: 'Transcribe this spoken audio accurately in its original language (English or Hindi). Return only the spoken transcript text with no extra commentary.',
                  },
                ],
              },
            }),
          { operationName: 'voice_transcribe' }
        );
        const transcript = (resp.text || '').trim();
        res.json({
          ok: true,
          transcript,
          language: detectSpokenLanguage(transcript, 'auto'),
        });
      } catch (err) {
        const msg = formatSafeGeminiError(err, 'gemini-3.5-transcribe');
        res.status(502).json({ error: msg });
      }
    }
  );

  // POST /api/voice/speak — Gemini Neural TTS (gemini-3.8-flash-lite-tts unary WAV)
  router.post(
    '/speak',
    requireVerifiedFirebaseUser,
    enforceEmergencyStop,
    voiceSpeakRateLimit,
    async (req: VoiceAuthenticatedRequest, res: Response) => {

      const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!rawText || rawText.length > 2400) {
        res.status(400).json({ error: 'Speech text must be between 1 and 2400 characters.' });
        return;
      }

      const reqVoice = String(req.body?.voiceName || DEFAULT_GOD_VOICE) as GeminiVoiceName;
      const voiceName: GeminiVoiceName = VALID_VOICE_NAMES.has(reqVoice)
        ? reqVoice
        : DEFAULT_GOD_VOICE;
      const lang = req.body?.language === 'hi' ? 'hi' : 'en';

      try {
        const ttsAi = getServerGeminiClient({ apiVersion: 'v1beta' });
        const response = await withGeminiTimeoutAndRetry(
          () =>
            ttsAi.models.generateContent({
              model: 'gemini-3.8-flash-lite-tts',
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: rawText,
                      speechMetadata: {
                        style:
                          lang === 'hi'
                            ? GOD_VOICE_DELIVERY_STYLE_HI
                            : GOD_VOICE_DELIVERY_STYLE_EN,
                      },
                    },
                  ],
                },
              ],
              config: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName },
                  },
                },
              },
            }),
          { operationName: 'voice_speak' }
        );

        const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (!base64Audio) {
          res.status(502).json({ error: 'Gemini TTS returned no audio payload.' });
          return;
        }

        res.json({
          ok: true,
          mimeType: 'audio/wav',
          audioBase64: base64Audio,
          voiceName,
          modelUsed: 'gemini-3.8-flash-lite-tts',
        });
      } catch (err) {
        const msg = formatSafeGeminiError(err, 'gemini-3.8-flash-lite-tts');
        res.status(502).json({ error: msg });
      }
    }
  );

  return router;
}
