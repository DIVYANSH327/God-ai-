import {spawnSync} from 'node:child_process';
import {freemem,totalmem} from 'node:os';
const id=process.argv[2];
if(!['qwen3.8:27b','qwen3:0.6b','smollm2:135m'].includes(id)){
  throw Error('Select qwen3.8:27b, qwen3:0.6b or smollm2:135m');
}
if(id==='qwen3.8:27b'){
  console.log('Qwen 3.8 requires approximately 18–19 GB of weights plus runtime overhead.');
  console.log('System RAM (GiB):', Math.round(totalmem()/2**30),'free:',Math.round(freemem()/2**30));
  if (totalmem()<20*2**30 && !process.argv.includes('--dedicated-gpu')){
    throw Error('Insufficient system memory for CPU inference. Use a memory-capable host or confirm sufficient dedicated VRAM with --dedicated-gpu.');
  }
}
const result=spawnSync('ollama',['pull',id],{
  shell:false,stdio:'inherit',env:{...process.env,OLLAMA_HOST:'127.0.0.1:11434'}
});
if(result.error)throw result.error;
process.exitCode=result.status??1;
