// Standalone, bounded local inference checks. No server credentials required.
import { inventory,infer } from '../src/server/modelStudio.ts';
const devices=await inventory(AbortSignal.timeout(15000));
if(!devices.length) throw Error('No supported model is installed or reachable.');
for(const {id} of devices){
  for(const prompt of ['What is the capital of France? Reply with one word.',
    'Calculate 17 times 23. Give the final number only.',
    'Write a Python function double(n) returning twice n. Only output the code.']){
    const response=await infer({model:id,prompt},AbortSignal.timeout(90000));
    console.log(JSON.stringify({prompt,...response}));
  }
}
