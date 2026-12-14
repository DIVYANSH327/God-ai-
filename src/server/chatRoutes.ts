import express, { type Response, type Router } from 'express';
import {
  GOD_CORE_MODEL,
  evaluateGodCoreRouting,
} from '../shared/godCoreLogic.ts';
import type { ExecutionMode } from '../shared/types.ts';
import {
  ALLOWED_EXECUTION_MODES,
  SCHEMA_LIMITS,
  validateChatPrompt,
} from '../shared/validation.ts';
import {
  defaultEmergencyStopStore,
  type EmergencyStopPolicyStore,
} from '../db/securityPolicyRepository.ts';
import type { AuthMiddleware, AuthenticatedRequest } from './authMiddleware.ts';
import {
  formatUpstreamGeminiError,
  type ChatTurnInput,
  type IntelligenceProviderAdapter,
} from './providers.ts';

export interface GodCoreChatRouterOptions {
  requireVerifiedUser: AuthMiddleware;
  provider: IntelligenceProviderAdapter;
  timeoutMs?: number;
  emergencyStopStore?: EmergencyStopPolicyStore;
}

const DEFAULT_STREAM_TIMEOUT_MS = 60_000;

export function createGodCoreChatRouter(options: GodCoreChatRouterOptions): Router {
  const router = express.Router();
  const streamTimeoutMs = options.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;
  const emergencyStopStore = options.emergencyStopStore ?? defaultEmergencyStopStore;

  // Protected intent classification endpoint
  router.post(
    '/classify',
    options.requireVerifiedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
      const check = validateChatPrompt(rawPrompt);
      if (!check.valid) {
        res.status(400).json({ error: check.error });
        return;
      }

      const rawMode = req.body?.executionMode;
      const executionMode: ExecutionMode = ALLOWED_EXECUTION_MODES.includes(rawMode)
        ? rawMode
        : 'cloud';

      let emergencyStop = false;
      try {
        const policy = await emergencyStopStore.getEffectiveState(req.authUser!.uid);
        emergencyStop = policy.engaged;
      } catch {
        res.status(503).json({
          error: 'Unable to verify authoritative Emergency Stop policy. Request blocked fail-closed.',
        });
        return;
      }

      const classification = evaluateGodCoreRouting({
        prompt: check.sanitizedPrompt,
        executionMode,
        emergencyStop,
        pairedLocalNodesCount: 0,
      });

      res.json({ classification });
    }
  );

  // Protected GOD Core streaming chat endpoint (SSE)
  router.post(
    '/chat',
    options.requireVerifiedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawMessage = typeof req.body?.message === 'string' ? req.body.message : '';
      const promptCheck = validateChatPrompt(rawMessage);
      if (!promptCheck.valid) {
        res.status(400).json({ error: promptCheck.error });
        return;
      }

      const rawMode = req.body?.executionMode;
      const executionMode: ExecutionMode = ALLOWED_EXECUTION_MODES.includes(rawMode)
        ? rawMode
        : 'cloud';

      let emergencyStop = false;
      try {
        const policy = await emergencyStopStore.getEffectiveState(req.authUser!.uid);
        emergencyStop = policy.engaged;
      } catch {
        res.status(503).json({
          error: 'Unable to verify authoritative Emergency Stop policy. Request blocked fail-closed.',
        });
        return;
      }

      const rawHistory = Array.isArray(req.body?.history) ? req.body.history : [];
      const sanitizedHistory: ChatTurnInput[] = [];
      for (const item of rawHistory.slice(-16)) {
        if (
          item &&
          typeof item === 'object' &&
          (item.role === 'user' || item.role === 'assistant') &&
          typeof item.content === 'string'
        ) {
          sanitizedHistory.push({
            role: item.role,
            content: item.content.slice(0, SCHEMA_LIMITS.MESSAGE_CONTENT_MAX),
          });
        }
      }

      const routing = evaluateGodCoreRouting({
        prompt: promptCheck.sanitizedPrompt,
        executionMode,
        emergencyStop,
        pairedLocalNodesCount: 0,
      });

      if (routing.executedBy === 'blocked-emergency-stop') {
        res.status(423).json({
          error: routing.policyBlockedReason,
          emergencyStop: true,
          classification: routing,
        });
        return;
      }

      if (routing.executedBy === 'blocked-policy') {
        res.status(403).json({
          error: routing.policyBlockedReason,
          classification: routing,
        });
        return;
      }

      if (routing.executedBy === 'blocked-local-unpaired') {
        res.status(409).json({
          error: routing.policyBlockedReason,
          classification: routing,
        });
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const abortController = new AbortController();
      let responseClosed = false;
      let streamCompleted = false;
      let terminalEventSent = false;
      let timedOut = false;

      const writeSse = (event: string, payload: unknown) => {
        if (!responseClosed && !res.writableEnded) {
          res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
      };

      const sendTerminal = (event: 'done' | 'error', payload: unknown) => {
        if (terminalEventSent || responseClosed || res.writableEnded) {
          return;
        }
        terminalEventSent = true;
        writeSse(event, payload);
      };

      // Detect actual client response disconnect (NEVER req.on('close'), which fires after body parse)
      const onResponseClose = () => {
        if (!res.writableFinished && !streamCompleted) {
          responseClosed = true;
          abortController.abort(new Error('Client disconnected from SSE stream.'));
        }
      };

      const onRequestAborted = () => {
        if (!res.writableFinished && !streamCompleted) {
          responseClosed = true;
          abortController.abort(new Error('Client aborted SSE request.'));
        }
      };

      res.on('close', onResponseClose);
      req.once('aborted', onRequestAborted);

      const timeoutHandle = setTimeout(() => {
        if (!streamCompleted && !responseClosed) {
          timedOut = true;
          abortController.abort(new Error('Upstream Gemini request timed out before completing.'));
        }
      }, streamTimeoutMs);

      writeSse('meta', routing);

      let accumulated = '';
      let chunkCount = 0;

      try {
        for await (const chunkText of options.provider.streamCompletion({
          prompt: promptCheck.sanitizedPrompt,
          history: sanitizedHistory,
          classifiedIntent: routing.intent,
          agentModuleNote: routing.agentModuleNote,
          signal: abortController.signal,
        })) {
          if (responseClosed || timedOut || abortController.signal.aborted) {
            break;
          }
          if (typeof chunkText === 'string' && chunkText.length > 0) {
            accumulated += chunkText;
            chunkCount += 1;
            writeSse('delta', { text: chunkText });
          }
        }

        streamCompleted = true;

        if (timedOut) {
          sendTerminal('error', {
            error: 'Upstream Gemini request timed out before completing the response.',
          });
        } else if (responseClosed) {
          // Client disconnected cleanly; do not write terminal event to closed socket
        } else if (chunkCount === 0 || accumulated.trim().length === 0) {
          sendTerminal('error', {
            error:
              'Model completed without returning any response text. Please retry or rephrase your prompt.',
          });
        } else {
          sendTerminal('done', {
            modelUsed: GOD_CORE_MODEL,
            intent: routing.intent,
            agentModuleNote: routing.agentModuleNote,
          });
        }
      } catch (err) {
        streamCompleted = true;
        if (timedOut) {
          sendTerminal('error', {
            error: 'Upstream Gemini request timed out before completing the response.',
          });
        } else if (!responseClosed) {
          sendTerminal('error', {
            error: formatUpstreamGeminiError(err, GOD_CORE_MODEL),
          });
        }
      } finally {
        clearTimeout(timeoutHandle);
        res.off('close', onResponseClose);
        req.off('aborted', onRequestAborted);
        if (!res.writableEnded) {
          res.end();
        }
      }
    }
  );

  return router;
}
