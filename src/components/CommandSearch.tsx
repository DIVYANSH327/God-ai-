import {useEffect,useRef,useState} from 'react';
import {ArrowUpRight, Search, X} from 'lucide-react';
import {PRIMARY_NAV_ITEMS,TOOL_HUB_MODULES} from '../shared/navigationConfig';
import {useGodWorkspace} from '../context/GodWorkspaceContext';

const links = [
  {id:'studio' as const,title:'Studio',description:'Local models and visual puzzles'},
  ...PRIMARY_NAV_ITEMS.map(item=>({...item,title:item.label})),
  ...TOOL_HUB_MODULES.map(item=>({...item,description:item.summary}))
];

export function CommandSearch(){
  const {setActiveSection}=useGodWorkspace();
  const dialog=useRef<HTMLDialogElement>(null);
  const [query,set]=useState('');
  const matches=links.filter(link=>(link.title+' '+link.description).toLowerCase().includes(query.toLowerCase().trim()));
  function launch(){set('');dialog.current?.showModal();dialog.current?.querySelector('input')?.focus()}
  useEffect(()=>{
    const toggle=(e:KeyboardEvent)=>{
      if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){
        e.preventDefault();
        if(dialog.current?.open) dialog.current.close(); else launch();
      }
    };
    window.addEventListener('keydown',toggle);
    return ()=>window.removeEventListener('keydown',toggle);
  },[]);
  return <>
    <button className="gx-search" onClick={launch} aria-label="Search workspaces"><Search size={15}/><span>Find a tool &nbsp; ⌘ / Ctrl K</span></button>
    <dialog className="gx-picker" aria-label="Search workspaces" ref={dialog}>
      <div><Search size={17}/><input aria-label="Find a tool" placeholder="Find a tool or workspace…" value={query}
        onChange={e=>set(e.target.value)} onKeyDown={e=>{
          if(e.key==='Enter' && matches.length){setActiveSection(matches[0].id);dialog.current?.close()}
        }}/><button onClick={()=>dialog.current?.close()} aria-label="Close search"><X size={18}/></button></div>
      {matches.map(link=><button key={link.id} onClick={()=>{setActiveSection(link.id);dialog.current?.close()}}>
        {link.title}<ArrowUpRight size={16}/></button>)}
      {!matches.length && <p>No matching workspace</p>}
    </dialog>
  </>
}
