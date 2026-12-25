import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createOpenAIProvider,createLocalProvider} from '../server/openai-provider.mjs';
import {parseModelList,parseModelPage} from '../server/model-discovery.mjs';

test('OpenAI-compatible adapter formats requests without altering transport inputs',async()=>{
  const requests=[],signal=new AbortController().signal,stream={};
  const adapter=createOpenAIProvider(async(endpoint,options)=>{requests.push({endpoint,...options});return stream;});
  const base={endpoint:'https://example.com/v1/chat/completions',credential:'fixture',authMode:'api-key',model:'model',messages:[{role:'user',content:'hello'}],maxOutputTokens:128,signal};
  for(const outputLimitParameter of ['max_tokens','max_completion_tokens','none'])assert.equal(await adapter.stream({...base,outputLimitParameter}),stream);
  assert.deepEqual(requests.map(r=>r.body),[
    {model:'model',messages:base.messages,stream:true,max_tokens:128},
    {model:'model',messages:base.messages,stream:true,max_completion_tokens:128},
    {model:'model',messages:base.messages,stream:true}
  ]);
  assert.ok(requests.every(r=>r.endpoint===base.endpoint&&r.credential==='fixture'&&r.authMode==='api-key'&&r.signal===signal));
  await assert.rejects(adapter.stream({...base,outputLimitParameter:'invalid'}),/Invalid output/);
  assert.equal(requests.length,3);
  assert.equal(adapter.capabilities.modelDiscovery,'declared');
});

test('provider adapters validate configuration and keep local credentials isolated',async()=>{
  let cloudSeen,localSeen;
  const cloud=createOpenAIProvider(async()=>{}, {discover:async(endpoint,options)=>{cloudSeen={endpoint,...options};return ['cloud-model'];}});
  assert.deepEqual(cloud.validateConfiguration({name:' Cloud ',endpoint:'https://example.com/v1/chat/completions'}),{name:'Cloud',endpoint:'https://example.com/v1/chat/completions'});
  assert.throws(()=>cloud.validateConfiguration({name:'Cloud',endpoint:'http://127.0.0.1'}));
  for(const name of ['line\nbreak','name\u202econtrol','bad\ud800'])assert.throws(()=>cloud.validateConfiguration({name,endpoint:'https://example.com'}),/Invalid provider/);
  assert.equal(cloud.validateConfiguration({name:'東京 🌱',endpoint:'https://example.com'}).name,'東京 🌱');
  const signal=new AbortController().signal;
  assert.deepEqual(await cloud.discover({endpoint:'https://example.com/v1/chat/completions',credential:'cloud-secret',authMode:'x-api-key',signal}),{models:['cloud-model'],hasMore:null,nextAfter:null});
  assert.equal(cloudSeen.endpoint,'https://example.com/v1/models');assert.equal(cloudSeen.credential,'cloud-secret');assert.equal(cloudSeen.authMode,'x-api-key');
  const transport=async options=>{localSeen=options;return 'stream';};transport.discover=async()=>['local-model'];
  const local=createLocalProvider(transport);
  for(const name of ['line\nbreak','name\u202econtrol','bad\ud800'])assert.throws(()=>local.validateConfiguration({type:'local-socket',name}),/Invalid local provider/);
  assert.equal(local.validateConfiguration({type:'local-socket',name:'東京 🌱'}).name,'東京 🌱');
  assert.deepEqual(local.validateConfiguration({type:'local-socket',name:' Local '}),{name:'Local'});
  assert.throws(()=>local.validateConfiguration({type:'local-socket',name:'Local',endpoint:'http://127.0.0.1'}));
  assert.deepEqual(await local.discover({signal,credential:'must-not-leak'}),{models:['local-model'],hasMore:null,nextAfter:null});
  assert.equal(await local.stream({endpoint:'https://example.com',credential:'must-not-leak',authMode:'api-key',model:'m',messages:[],outputLimitParameter:'max_tokens',maxOutputTokens:16,signal}),'stream');
  assert.equal(localSeen.credential,undefined);assert.equal(localSeen.authMode,undefined);assert.equal(localSeen.endpoint,undefined);assert.equal(localSeen.body.model,'m');
});

test('adapter errors are standardized and omit provider details',async()=>{
  const adapter=createOpenAIProvider(async()=>{throw new Error('private-key and internal response');});
  const request={endpoint:'https://example.com',credential:'private-key',model:'m',messages:[],outputLimitParameter:'max_tokens',maxOutputTokens:16,signal:new AbortController().signal};
  await assert.rejects(adapter.stream(request),error=>error.code==='unavailable'&&!error.message.includes('private-key')&&!error.message.includes('internal response'));
  const cancelled=new AbortController();cancelled.abort();
  await assert.rejects(adapter.stream({...request,signal:cancelled.signal}),error=>error.code==='cancelled');
  await assert.rejects(adapter.discover({endpoint:'https://example.com/custom',signal:request.signal}),error=>error.code==='unsupported');
});

test('both provider adapters support a bounded streaming check',async()=>{
  const makeStream=()=>Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n']);
  const transport=async()=>makeStream();transport.discover=async()=>[];
  const request={model:'m',messages:[{role:'user',content:'fixture'}],outputLimitParameter:'max_tokens',maxOutputTokens:16,signal:new AbortController().signal};
  for(const adapter of [createOpenAIProvider(async()=>makeStream()),createLocalProvider(transport)]){
    assert.equal(adapter.capabilities.healthCheck,'declared');await adapter.check(request);
  }
});


test('malformed model lists produce sanitized adapter errors',async()=>{
 const adapter=createOpenAIProvider(async()=>{}, {discover:async()=>parseModelList('{"private-key":')});
 await assert.rejects(adapter.discover({endpoint:'https://example.com/v1/chat/completions',signal:new AbortController().signal}),error=>error.code==='invalid_response'&&!error.message.includes('private-key'));
 for(const body of ['{}','{"data":[{"id":""}]}','{"data":false}'])assert.throws(()=>parseModelList(body),error=>error.code==='invalid_response');
});


test('model discovery accepts large bounded lists and rejects overflow',()=>{
  const entries=Array.from({length:1000},(_,index)=>({id:`provider/model-${index}`}));
  assert.deepEqual(parseModelList(JSON.stringify({data:entries})),entries.map(item=>item.id));
  assert.throws(()=>parseModelList(JSON.stringify({data:[...entries,{id:'overflow'}]})),error=>error.code==='invalid_response');
  assert.deepEqual(parseModelList(JSON.stringify({data:[entries[0],entries[0]]})),[entries[0].id]);
});

test('discovery accepts provider-specific IDs and rejects control characters',()=>{
  const names=['org/model:2026','model with spaces','模型-v1.2'];
  assert.deepEqual(parseModelList(JSON.stringify({data:names.map(id=>({id}))})),names);
  for(const id of ['model\nname','model\u0000name','model\u0085name','model\u202ename','model\u2066name','model\u061cname'])assert.throws(()=>parseModelList(JSON.stringify({data:[{id}]})),error=>error.code==='invalid_response');
});


test('model pages retain only a valid pagination signal and never follow provider cursors',()=>{
  assert.deepEqual(parseModelPage(JSON.stringify({data:[{id:'first'}],has_more:true,next:'https://private.invalid/secret'})),{models:['first'],hasMore:true,nextAfter:'first'});
  assert.deepEqual(parseModelPage(JSON.stringify({data:[],has_more:false})),{models:[],hasMore:false,nextAfter:null});
  assert.deepEqual(parseModelPage(JSON.stringify({data:[]})),{models:[],hasMore:null,nextAfter:null});
  for(const value of [null,'true',1,{},[]])assert.throws(()=>parseModelPage(JSON.stringify({data:[],has_more:value})),error=>error.code==='invalid_response');
  for(const id of ['bad\ud800','bad\udfff'])assert.throws(()=>parseModelPage(JSON.stringify({data:[{id}],has_more:true})),error=>error.code==='invalid_response');
  assert.equal(parseModelPage(JSON.stringify({data:[{id:'model-👩‍💻'}],has_more:true})).nextAfter,'model-👩‍💻');
});
