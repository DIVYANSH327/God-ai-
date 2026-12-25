import {useState} from 'react';
import {ArrowRight, Aperture, ArrowUpRight, LockKeyhole} from 'lucide-react';
import {useGodWorkspace} from '../context/GodWorkspaceContext';
import {Orbit} from './Orbit';

export function AuthGate(){
  const {signInWithGoogle, enterPreviewMode, authError}=useGodWorkspace();
  const [pending,setPending]=useState(false);
  return <main className="gx gx-gate">
    <header><strong><Aperture/> GOD-X</strong><span>OSIRA TECH</span></header>
    <div className="gx-opening">
      <Orbit/>
      <div>
        <small>01 / INTELLIGENCE WORKSPACE</small>
        <h1>One question.<br/><em>Many ways in.</em></h1>
        <p>Try a model, explore a visual puzzle or plan a mission with specialist agents.</p>
        <div className="gx-row">
          <button className="gx-primary" disabled={pending} onClick={async()=>{
            setPending(true);try{await signInWithGoogle()}finally{setPending(false)}
          }}>{pending?'Connecting…':'Sign in with Google'} <ArrowRight/></button>
          <button disabled={pending} onClick={enterPreviewMode}>Explore preview <ArrowUpRight/></button>
        </div>
        {authError && <p role="alert">{authError}</p>}
        <p className="gx-note"><LockKeyhole/> Preview runs visual exercises locally. Model requests require sign-in.</p>
      </div>
    </div>
    <footer>GOD-X <span>RESEARCH &nbsp; / &nbsp; ENGINEERING &nbsp; / &nbsp; LEARNING</span></footer>
  </main>
}
