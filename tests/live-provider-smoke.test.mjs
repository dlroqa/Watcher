import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {runLiveProviderSmoke} from '../scripts/live-provider-smoke.mjs';

test('live smoke harness sends a synthetic prompt through the gateway',async()=>{
  let sent;
  await runLiveProviderSmoke({endpoint:'https://provider.example/v1/chat/completions',model:'model-a',apiKey:'test-key'},{providerStream:async(endpoint,options)=>{
    sent={endpoint,options};return Readable.from(['data: {"choices":[{"delta":{"content":"READY"}}]}\n\n','data: [DONE]\n\n']);
  }});
  assert.equal(sent.endpoint,'https://provider.example/v1/chat/completions');
  assert.equal(sent.options.credential,'test-key');assert.equal(sent.options.body.max_tokens,64);
  assert.deepEqual(sent.options.body.messages,[{role:'user',content:'Reply with the word READY.'}]);
  await runLiveProviderSmoke({endpoint:'https://provider.example/v1/chat/completions',model:'model-a',apiKey:'test-key',outputLimitParameter:'max_completion_tokens'},{providerStream:async(_endpoint,options)=>{
    sent=options;return Readable.from(['data: {"choices":[{"delta":{"content":"READY"}}]}\n\n','data: [DONE]\n\n']);
  }});
  assert.equal(sent.body.max_completion_tokens,64);assert.equal(sent.body.max_tokens,undefined);
  await assert.rejects(runLiveProviderSmoke({endpoint:'https://provider.example',model:'a',apiKey:'key',outputLimitParameter:'none'}),/output limit/);
  await assert.rejects(runLiveProviderSmoke({endpoint:'http://provider.example',model:'a',apiKey:'key'}),/endpoint/);
});
