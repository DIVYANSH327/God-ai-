import assert from 'node:assert/strict';
import test from 'node:test';
import {apiOrigin,apiUrl} from './apiOrigin.ts';
import {apiFetch} from './apiFetch.ts';

test('same-origin and split hosting preserve API paths, encoded ids and queries',()=>{
  const path='/api/visionbench/scenes/a%2Fb/image.png?seed=2&format=png';
  assert.equal(apiUrl(path,apiOrigin()),path);
  assert.equal(apiUrl(path,apiOrigin('https://service.example.org/')),'https://service.example.org'+path);
  assert.equal(apiOrigin('http://127.0.0.1:3000', true),'http://127.0.0.1:3000');
});
test('invalid origins and non-API destinations never receive user headers',()=>{
  for(const raw of ['http://127.0.0.1:3000','http://example.org','https://u:p@example.org','https://example.org/api',
    '//example.org','https://example.org?x','https://example.org#frag']) assert.throws(()=>apiOrigin(raw));
  for(const path of ['//example.org/api/x','https://example.org','/api/../index','/api/%2e%2e/private','/api/x#frag'])
    assert.throws(()=>apiUrl(path,''));
});
test('API wrapper preserves cancellation, headers and streaming and blocks redirects',async t=>{
  const controller=new AbortController();
  t.mock.method(globalThis,'fetch',async (url:string,opts:RequestInit)=>{
    assert.equal(url,'/api/god-core/chat');
    assert.equal(opts.signal,controller.signal);
    assert.equal(opts.redirect,'error');
    assert.equal(opts.credentials,'same-origin');
    assert.equal(new Headers(opts.headers).get('Authorization'),'Bearer test-fixture');
    return new Response('data: ok\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const res=await apiFetch('/api/god-core/chat',{method:'POST',signal:controller.signal,
    headers:{Authorization:'Bearer test-fixture'}});
  assert.equal(res.bodyUsed,false);
  assert.equal(await res.text(),'data: ok\n\n');
});
