import test from 'node:test';
import assert from 'node:assert/strict';
import {validTask} from '../shared/studio.ts';
import {infer,inventory} from './modelStudio.ts';

test('Studio accepts bounded plain prompts and rejects arbitrary runtimes and fields',()=>{
  const valid={model:'qwen3.8:27b',prompt:'Test'};
  assert.equal(validTask(valid),true);
  for(const v of [null,{}, {...valid,model:'custom'}, {...valid,prompt:'  '},
    {...valid,prompt:'ü'.repeat(1501)}, {...valid,endpoint:'http://example.org'}])
    assert.equal(validTask(v),false);
});

test('Studio detects exact Ollama tags, limits generation and never silently switches models',async t=>{
  const original=process.env.GODX_MODEL_PYTHON;
  delete process.env.GODX_MODEL_PYTHON;
  t.after(()=>{if(original)process.env.GODX_MODEL_PYTHON=original;});
  const model='qwen3.8:27b';
  let generations=0;
  t.mock.method(globalThis,'fetch',async(url:string,options: RequestInit)=>{
    assert.equal(options.redirect,'error');
    if(url==='http://127.0.0.1:11434/api/tags') return Response.json({models:[{name:model},{name:'other'}]});
    assert.equal(url,'http://127.0.0.1:11434/api/chat');
    const body=JSON.parse(String(options.body));
    assert.equal(body.options.num_predict,256);
    assert.equal(body.model,model);
    generations++;
    return Response.json({model,done:true,message:{content:'fixture'},eval_count:3});
  });
  const signal=AbortSignal.timeout(2000);
  assert.deepEqual(await inventory(signal),[{id:model,runtime:'Ollama'}]);
  await assert.rejects(infer({model:'qwen3:0.6b',prompt:'test'},signal));
  const result=await infer({model,prompt:'test'},signal);
  assert.equal(result.tokens,3);
  assert.equal(generations,1);
});
