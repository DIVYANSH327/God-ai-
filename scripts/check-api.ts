// Read only. Check the two dashboard contracts and browser preflight without tokens.
import {apiOrigin} from '../src/shared/apiOrigin.ts';

const endpoint = apiOrigin(process.argv[2], true);
const origin = apiOrigin(process.argv[3] || 'https://god-ai.amplify.app', true);
if (!endpoint || !origin) throw Error('Provide the Express origin and optionally the frontend origin.');
async function check(path:string, preflight=false) {
  const response = await fetch(endpoint+path, {
    method:preflight?'OPTIONS':'GET', redirect:'error', signal:AbortSignal.timeout(12000),
    headers:{Origin:origin,...(preflight?{'Access-Control-Request-Method':'POST',
      'Access-Control-Request-Headers':'authorization,content-type'}:{})},
  });
  console.log(path, response.status);
  if(!response.ok) throw Error('HTTP '+response.status);
  if(origin !== endpoint && response.headers.get('Access-Control-Allow-Origin')!==origin)
    throw Error('Missing exact allowed origin');
  if(preflight){
    const list=(name:string)=>(response.headers.get(name)||'').toLowerCase().split(',').map(s=>s.trim());
    const headers=list('Access-Control-Allow-Headers');
    if(!list('Access-Control-Allow-Methods').includes('post') ||
      !headers.includes('authorization') || !headers.includes('content-type')) throw Error('Incomplete preflight');
    return;
  }
  if(!response.headers.get('content-type')?.includes('application/json')) throw Error('Expected JSON, check SPA rewrites');
  const data=await response.json();
  if(path==='/api/health' ? data.ok!==true || data.name!=='GOD-X' : typeof data.geminiConfigured!=='boolean')
    throw Error('Unexpected GOD-X response');
}
await check('/api/health');
await check('/api/system/info');
if(endpoint!==origin) await check('/api/god-core/chat',true);
console.log('Dashboard API checks passed. Authenticated inference requires a separate test.');
