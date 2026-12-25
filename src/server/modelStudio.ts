import { execFile } from 'node:child_process';
import { Router } from 'express';
import { models, validTask, type ModelId, type StudioResult } from '../shared/studio.ts';
import { createEmergencyStopGuard, defaultEmergencyStopStore, type EmergencyStopPolicyStore } from '../db/securityPolicyRepository.ts';
import { recordDigitalCoreAudit } from './digitalCore/auditLedger.ts';
import { createOperationRateLimiter, type AuthMiddleware, type OperationRateLimitConsumer, type AuthenticatedRequest } from './authMiddleware.ts';

const endpoint = 'http://127.0.0.1:11434/api/';
function worker(signal: AbortSignal, task?: {model: ModelId; prompt: string}): Promise<unknown> {
  const bin = process.env.GODX_MODEL_PYTHON;
  if (!bin) return Promise.reject(new Error('Worker disabled'));
  return new Promise((resolve, reject) => {
    const child = execFile(bin, ['-I', 'workers/local_models.py', ...(task ? [] : ['--list'])], {
      signal, maxBuffer: 65536, timeout: 90000, windowsHide: true,
      env: Object.fromEntries(['PATH','HOME','USERPROFILE','SystemRoot','TEMP','TMP','GODX_MODEL_DIR']
        .filter(k => process.env[k]).map(k => [k,process.env[k]])),
    }, (error, stdout) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Invalid worker output')); }
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(task ? JSON.stringify(task) : '');
  });
}

export async function inventory(signal: AbortSignal) {
  const [tags, files] = await Promise.all([
    fetch(endpoint + 'tags', { redirect:'error', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) })
      .then(async r => r.ok ? (await r.json()).models.map((m: {name:string}) => m.name) : [])
      .catch(() => []),
    worker(signal).catch(() => []),
  ]);
  return models.flatMap(({id}) => {
    if (tags.includes(id)) return [{id, runtime: 'Ollama' as StudioResult['runtime']}];
    if (id !== 'qwen3.8:27b' && Array.isArray(files) && files.includes(id))
      return [{id, runtime: 'llama.cpp' as StudioResult['runtime']}];
    return [];
  });
}

export async function infer(task: {model: ModelId; prompt: string}, signal: AbortSignal): Promise<StudioResult> {
  if (!validTask(task)) throw Error('Invalid task');
  const start = Date.now();
  const active = (await inventory(signal)).find(m => m.id === task.model);
  if (!active) throw Error('Model unavailable');
  let result;
  if (active.runtime === 'Ollama') {
    const response = await fetch(endpoint + 'chat', {
      method:'POST', redirect:'error', signal, headers:{'Content-Type':'application/json'},
      body:JSON.stringify({model:task.model, stream:false, messages:[{role:'user',content:task.prompt}],
        ...(task.model.startsWith('qwen') ? {think:false} : {}),
        options:{temperature:0, num_ctx:4096, num_predict:256}}),
    });
    if (!response.ok) throw Error('Model unavailable');
    const data = await response.json();
    if (!data.done || data.model !== task.model) throw Error('Incomplete response');
    result = {answer:data.message?.content, tokens:data.eval_count, truncated:data.done_reason === 'length'};
  } else {
    result = await worker(signal,task) as Pick<StudioResult,'answer'|'tokens'|'truncated'>;
  }
  if (typeof result.answer !== 'string' || !result.answer.trim() || !Number.isInteger(result.tokens)
      || result.tokens < 1 || result.tokens > 256) throw Error('Invalid response');
  return {...result, runtime:active.runtime, model:task.model, elapsedMs:Date.now()-start};
}

export function studioRouter(auth:AuthMiddleware, consume:OperationRateLimitConsumer,
  store:EmergencyStopPolicyStore = defaultEmergencyStopStore) {
  const router = Router();
  let busy = false;
  router.use(auth, createOperationRateLimiter({operation:'studio', maxRequests:12,windowMs:60000,consume}),
    createEmergencyStopGuard({store,actionLabel:'model studio'}));
  router.post('/:action', async (req:AuthenticatedRequest,res) => {
    res.setHeader('Cache-Control','no-store');
    const list = req.params.action === 'models';
    if (!list && (req.params.action !== 'run' || !validTask(req.body))) return void res.sendStatus(400);
    if (busy) return void res.sendStatus(429);
    busy = true;
    const uid = req.authUser!.uid;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(list ? 15000 : 90000)]);
    res.once('close', () => controller.abort());
    let checking = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try { if ((await store.getEffectiveState(uid)).engaged) controller.abort(); }
      catch { controller.abort(); }
      finally { checking = false; }
    }, 1500);
    try {
      if (list) return void res.json({installed: await inventory(signal)});
      const audit = {category:'agent', actor:uid, actorType:'user', tenantId:uid, target:req.body.model,
        severity:'info', outcome:'info'} as const;
      const start = await recordDigitalCoreAudit({...audit,eventType:'studio_request',detail:'Single text request'});
      const result = await infer(req.body, signal);
      if ((await store.getEffectiveState(uid)).engaged || signal.aborted) throw Error('Stopped');
      await recordDigitalCoreAudit({...audit,eventType:'studio_result',correlationId:start.id,
        detail:result.tokens + ' generated tokens, ' + result.elapsedMs + ' ms'});
      if (!signal.aborted) res.json(result);
      else if (!res.destroyed) res.sendStatus(503);
    } catch {
      if (!res.destroyed) res.sendStatus(503);
    } finally {
      clearInterval(timer);
      busy = false;
    }
  });
  return router;
}
