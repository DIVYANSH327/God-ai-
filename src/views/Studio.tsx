import { apiFetch } from '../shared/apiFetch';
import {useEffect,useRef,useState} from 'react';
import {ArrowUpRight, ArrowUp, ArrowRight, Box, CircuitBoard, Code2, Orbit as Planet, RefreshCw, Square, Workflow, X} from 'lucide-react';
import {useGodWorkspace} from '../context/GodWorkspaceContext';
import {Orbit} from '../components/Orbit';
import {models, validTask, type ModelId, type StudioResult} from '../shared/studio';
import {generateDatasetBundle} from '../visionbench/questionOracle';

function Geometry(){
  const [example,set]=useState(0);
  const [guess,change]=useState('');
  const [reveal,show]=useState(false);
  const bundle=useRef<ReturnType<typeof generateDatasetBundle> | null>(null);
  if(!bundle.current) bundle.current=generateDatasetBundle({sceneCount:24,baseSeed:20261206});
  const {scenes,questions}=bundle.current;
  const tasks=questions.filter(q=>q.category==='object_counting' && q.oracleParams.countType==='box');
  const task=tasks[example];
  const scene=scenes.find(s=>s.sceneId===task.sceneId)!;
  return <section className="gx-puzzle">
    <svg viewBox="0 0 800 600" role="img" aria-label="Warehouse plan with labeled objects">
      {scene.objects.map(o=><g key={o.id}>
        <rect x={o.bbox.x} y={o.bbox.y} width={o.bbox.width} height={o.bbox.height}
          rx="6" fill={o.type==='box'?'#ffc683':o.type==='safety_zone'?'#143537':'#808fee'} stroke="#b4d8e1"/>
        <text x={o.center.x} y={o.center.y+7} textAnchor="middle" fontSize="19" fill={o.type==='safety_zone'?'white':'#080e16'}>{o.id}</text>
      </g>)}
    </svg>
    <div><small>VISIONBENCH / {example+1} OF {tasks.length}</small>
      <h2>How many amber boxes?</h2>
      <p>Check your count against the scene geometry. This exercise runs in your browser without an AI model.</p>
      <form className="gx-row" onSubmit={e=>{e.preventDefault();show(true)}}>
        <input aria-label="Number of boxes" type="number" required min="0" max="999" value={guess}
          onChange={e=>{change(e.target.value);show(false)}}/>
        <button className="gx-primary">Check answer</button>
        <button type="button" onClick={()=>{set((example+1)%tasks.length);change('');show(false)}}>Next <ArrowRight/></button>
      </form>
      {reveal && <p role="status">{Number(guess)===Number(task.expectedAnswer)?'Correct.':'Try counting again.'} {task.oracleCalculation}</p>}
    </div>
  </section>;
}

type Installed = {id: ModelId; runtime:string};
export function Studio(){
  const {firebaseUser:user,profile,setActiveSection:open,signInWithGoogle}=useGodWorkspace();
  const [installed,setInstalled]=useState<Installed[]>([]);
  const [model,pick]=useState<ModelId>('qwen3.8:27b');
  const [prompt,write]=useState('');
  const [result,save]=useState<StudioResult>();
  const [error,fail]=useState('');
  const [busy,wait]=useState(false);
  const [panel,view]=useState<'models'|'puzzle'|'prompt'>('models');
  const [health,report]=useState('Checking API');
  const [revision,refresh]=useState(0);
  const request=useRef<AbortController|null>(null);
  const available=installed.some(m=>m.id===model);
  const stopped=profile.emergencyStop;
  useEffect(()=>{
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]);
    setInstalled([]); report('Checking API');
    (async()=>{
      const response=await apiFetch('/api/health',{signal,cache:'no-store'});
      if(!response.ok || !(await response.json()).ok) throw Error();
      if(!user || stopped){report(stopped?'Stop active':'Sign in to check models');return}
      const token=await user.getIdToken();
      const res=await apiFetch('/api/studio/models',{method:'POST',headers:{Authorization:'Bearer '+token},signal});
      if(!res.ok) { report('Model check failed · '+res.status);return; }
      const data=await res.json();
      if(!Array.isArray(data.installed)) throw Error();
      if(!controller.signal.aborted){
        setInstalled(data.installed);
        if(data.installed.length) pick(data.installed[0].id);
        report(data.installed.length?'Runtime detected':'No local models detected');
      }
    })().catch(()=>{if(!controller.signal.aborted) report('API unavailable')});
    return ()=>{controller.abort(); request.current?.abort()};
  },[user,stopped,revision]);

  async function run(){
    if(!user || !available || stopped || request.current || !validTask({model,prompt}))return;
    const controller=new AbortController();
    request.current=controller;
    wait(true);fail('');save(undefined);
    try{
      const response=await apiFetch('/api/studio/run',{method:'POST',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(95000)]),
        headers:{Authorization:'Bearer '+await user.getIdToken(),'Content-Type':'application/json'},
        body:JSON.stringify({model,prompt})});
      if(!response.ok)throw Error(response.status===429?'Runtime busy or quota reached. Try later.':'Request stopped or unavailable · '+response.status);
      const answer=await response.json();
      if(!answer.answer || answer.model!==model)throw Error('Unexpected model response');
      if(!controller.signal.aborted) save(answer);
    }catch(e){fail(controller.signal.aborted?'Stopped.':e instanceof Error?e.message:'Request failed.')}
    finally{wait(false);request.current=null}
  }

  function choose(id:ModelId){pick(id);view('prompt');save(undefined);fail('')}
  return <div className="gx gx-studio">
    <section className="gx-hero"><Orbit/>
      <small>OSIRA TECH &nbsp; / &nbsp; GOD-X</small>
      <h1>What will you<br/><em>explore today?</em></h1>
      <div className="gx-row">
        <button className="gx-primary" onClick={()=>open('chat')}>Open chat <ArrowUpRight/></button>
        <button onClick={()=>open('agent_command')}><Workflow/> Plan a mission</button>
      </div>
    </section>
    <div className="gx-heading"><h2>Model studio</h2>
      <button disabled={busy} onClick={()=>refresh(revision+1)} aria-label={'Refresh runtime status. '+health}><RefreshCw/>{health}</button>
    </div>
    <div className="gx-cards">
      {models.map((m,i)=>{
        const match=installed.find(v=>v.id===m.id);
        const Icon=[Planet,CircuitBoard,Box][i];
        return <button key={m.id} className="gx-card" disabled={busy} aria-pressed={panel==='prompt'&&model===m.id} onClick={()=>choose(m.id)}>
          <span><Icon/><b>{m.size}</b><ArrowUpRight/></span>
          <strong>{m.name}</strong><p>{m.use}</p>
          <small className={match?'gx-ready':''}>{match?.runtime || (user && health==='Runtime detected'?'Not installed':'Check setup')}</small>
        </button>
      })}
    </div>
    {panel==='prompt' && <section className="gx-console">
      <div className="gx-heading"><h2>{models.find(m=>m.id===model)?.name} · Single prompt</h2>
        <button disabled={busy} onClick={()=>view('models')} aria-label="Close prompt"><X/></button></div>
      {available ? <>
        <textarea aria-label="Model prompt" disabled={busy} value={prompt} onChange={e=>{write(e.target.value);save(undefined);fail('')}} placeholder="Enter a question or a coding task"/>
        <div className="gx-row"><p>{new TextEncoder().encode(prompt).length} / 3,000 bytes · 256 output tokens · server host</p>
          {busy?<button onClick={()=>request.current?.abort()}><Square/> Stop</button>:
          <button className="gx-primary" disabled={stopped||!validTask({model,prompt})} onClick={run}>Run <ArrowUp/></button>}</div>
        {result && <article><pre>{result.answer}</pre><p>{result.runtime} · {result.tokens} tokens · {(result.elapsedMs/1000).toFixed(1)} s {result.truncated?'· Output limit reached':''}</p></article>}
        {error && <p role="alert">{error}</p>}
      </>:<>
        <p>{model==='qwen3.8:27b'?'Requires a high-memory host. The Ollama download is about 18–19 GB.':'For a lightweight text model, install on the Express server host.'} Run this command on that host with Ollama installed, then refresh the status.</p>
        <pre>ollama pull {model}</pre>
        {!user && <button onClick={()=>void signInWithGoogle()}>Sign in to check availability <ArrowRight/></button>}
      </>}
    </section>}
    <div className="gx-heading"><h2>Try a task</h2><span>WORKSPACES</span></div>
    <div className="gx-row gx-actions">
      <button disabled={busy} onClick={()=>view(panel==='puzzle'?'models':'puzzle')}><Box/> {panel==='puzzle'?'Close puzzle':'Solve a visual puzzle'} <b>Offline</b></button>
      <button onClick={()=>open('my_llm')}><Code2/> Check training readiness <ArrowUpRight/></button>
      <button onClick={()=>open('knowledge')}><Planet/> Explore memory <ArrowUpRight/></button>
    </div>
    {panel==='puzzle' && <Geometry/>}
  </div>
}
