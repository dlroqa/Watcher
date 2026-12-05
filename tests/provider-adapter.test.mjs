import test from 'node:test';
import assert from 'node:assert/strict';
import {createOpenAIProvider} from '../server/openai-provider.mjs';

test('OpenAI-compatible adapter formats requests without altering transport inputs',async()=>{
  const requests=[],signal=new AbortController().signal,stream={};
  const adapter=createOpenAIProvider(async(endpoint,options)=>{requests.push({endpoint,...options});return stream;});
  const base={endpoint:'https://example.com/v1/chat/completions',credential:'fixture',model:'model',messages:[{role:'user',content:'hello'}],maxOutputTokens:128,signal};
  for(const outputLimitParameter of ['max_tokens','max_completion_tokens','none'])assert.equal(await adapter.stream({...base,outputLimitParameter}),stream);
  assert.deepEqual(requests.map(r=>r.body),[
    {model:'model',messages:base.messages,stream:true,max_tokens:128},
    {model:'model',messages:base.messages,stream:true,max_completion_tokens:128},
    {model:'model',messages:base.messages,stream:true}
  ]);
  assert.ok(requests.every(r=>r.endpoint===base.endpoint&&r.credential==='fixture'&&r.signal===signal));
  await assert.rejects(adapter.stream({...base,outputLimitParameter:'invalid'}),/Invalid output/);
  assert.equal(requests.length,3);
  assert.equal(adapter.capabilities.modelDiscovery,'unsupported');
});
