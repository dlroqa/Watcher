import test from 'node:test';
import assert from 'node:assert/strict';
import {ConnectorRegistry} from '../packages/core/registry.mjs';
const manifest = {id:'test',version:1,environment:'browser'};
test('versioned connector manifests validate operations and return detached snapshots',()=>{
 const r=new ConnectorRegistry(),operation={id:'search-memory',description:'Find notes',effect:'read-only'},source={...manifest,operations:[operation]};
 r.register(source,{execute:async()=>true});operation.description='changed';source.operations.push({id:'new',description:'New',effect:'writes'});
 const listed=r.list();assert.deepEqual(listed[0].operations,[{id:'search-memory',description:'Find notes',effect:'read-only'}]);
 listed[0].operations[0].effect='writes';listed[0].operations.push({id:'extra'});assert.deepEqual(r.list()[0].operations,[{id:'search-memory',description:'Find notes',effect:'read-only'}]);
 for(const invalid of [
  {...manifest,version:2},{...manifest,version:2,implementationRevision:'bad revision'},{...manifest,version:1,implementationRevision:'fixture-v1'},{...manifest,id:'a'.repeat(65)},{...manifest,extra:'unsupported'},
  {...manifest,operations:'invalid'},{...manifest,operations:Array(33).fill(operation)},
  {...manifest,operations:[{id:'bad',description:'Line\nbreak',effect:'read-only'}]},
  {...manifest,operations:[{id:'bad',description:' ',effect:'read-only'}]},
  {...manifest,operations:[{id:'bad',description:'x'.repeat(257),effect:'read-only'}]},
  {...manifest,operations:[{id:'bad',description:'Example',effect:'trusted'}]},
  {...manifest,operations:[{id:'bad',description:'Example',effect:'writes',permissions:[]}]},
  {...manifest,operations:[operation,operation]}
 ])assert.throws(()=>new ConnectorRegistry().register(invalid),/Invalid connector/);
});

test('duplicate registration rejected',()=>{const r=new ConnectorRegistry();r.register(manifest);assert.throws(()=>r.register(manifest));});
test('unimplemented connector fails closed',async()=>{const r=new ConnectorRegistry();r.register(manifest);await assert.rejects(r.execute('test',{},{}),/unavailable/);});
test('wrong environment or missing grant rejected',async()=>{const r=new ConnectorRegistry();r.register(manifest,{execute:async()=>1});await assert.rejects(r.execute('test',{}, {actorId:'a',environment:'server',grants:['test']}),/denied/);await assert.rejects(r.execute('test',{}, {actorId:'a',environment:'browser',grants:[]}),/denied/);});
test('authorized connector executes',async()=>{const r=new ConnectorRegistry();r.register(manifest,{execute:async x=>x});assert.equal(await r.execute('test',42,{actorId:'a',environment:'browser',grants:['test']}),42);});
test('connector rejects oversized or unserializable input and output',async()=>{
 const r=new ConnectorRegistry({maxInputBytes:20,maxOutputBytes:20});r.register(manifest,{execute:async()=>('x'.repeat(30))});
 const context={actorId:'a',environment:'browser',grants:['test']};
 await assert.rejects(r.execute('test','x'.repeat(30),context),/input limit/);
 await assert.rejects(r.execute('test',{},context),/output limit/);
 const circular={};circular.self=circular;await assert.rejects(r.execute('test',circular,context),/JSON serializable/);
 await assert.rejects(r.execute('test',{}, {...context,grants:'test'}),/denied/);
});
test('timeout signals adapter and does not release a still-running slot',async()=>{
 const r=new ConnectorRegistry({maxConcurrent:1,timeoutMs:30});let finish,signal;
 r.register(manifest,{execute:(_input,context)=>{signal=context.signal;return new Promise(resolve=>{finish=resolve;});}});
 const context={actorId:'a',environment:'browser',grants:['test']};
 await assert.rejects(r.execute('test',{},context),/timed out/);assert.equal(signal.aborted,true);
 await assert.rejects(r.execute('test',{},context),/concurrency limit/);
 finish('done');await new Promise(resolve=>setImmediate(resolve));
 const controller=new AbortController();controller.abort();await assert.rejects(r.execute('test',{}, {...context,signal:controller.signal}),/cancelled/);
});


test('cancelled connector work does not serialize a late adapter result',async()=>{
 const r=new ConnectorRegistry({maxConcurrent:1});let release,started,serialized=0;
 const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 r.register(manifest,{execute:async()=>{started();await gate;return {toJSON(){serialized++;return {value:'stale'};}};}});
 r.register({id:'other',version:1,environment:'browser'},{execute:async()=>42});
 const controller=new AbortController(),context={actorId:'a',environment:'browser',grants:['test','other']};
 const pending=r.execute('test',{}, {...context,signal:controller.signal});await ready;controller.abort();
 await assert.rejects(pending,/cancelled or timed out/);await assert.rejects(r.execute('other',{},context),/concurrency limit/);
 release();await new Promise(resolve=>setImmediate(resolve));assert.equal(serialized,0);assert.equal(await r.execute('other',{},context),42);
});

test('cancellation while serializing output discards the result',async()=>{
 const r=new ConnectorRegistry(),controller=new AbortController();
 r.register(manifest,{execute:async()=>({toJSON(){controller.abort();return {value:'stale'};}})});
 await assert.rejects(r.execute('test',{}, {actorId:'a',environment:'browser',grants:['test'],signal:controller.signal}),/cancelled or timed out/);
});

test('retiring a connector cancels active work and keeps its slot until it settles',async()=>{
 const r=new ConnectorRegistry({maxConcurrent:1,timeoutMs:5000});let release,started,signal;
 const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 r.register(manifest,{execute:async(_input,context)=>{signal=context.signal;started();await gate;return 'stale';}});
 r.register({id:'other',version:1,environment:'browser'},{execute:async()=>42});
 const context={actorId:'a',environment:'browser',grants:['test','other']};
 const pending=r.execute('test',{},context);await ready;
 assert.equal(r.retire('test'),true);assert.equal(r.retire('test'),true);assert.equal(r.retire('missing'),false);
 await assert.rejects(pending,/cancelled or timed out/);assert.equal(signal.aborted,true);
 assert.equal(r.list().find(item=>item.id==='test').available,false);
 await assert.rejects(r.execute('test',{},context),/unavailable/);
 await assert.rejects(r.execute('other',{},context),/concurrency limit/);
 assert.throws(()=>r.register(manifest,{execute:async()=>1}),/Duplicate/);
 release();await new Promise(resolve=>setImmediate(resolve));assert.equal(await r.execute('other',{},context),42);
});

test('retiring before dispatch prevents an adapter from starting',async()=>{
 const r=new ConnectorRegistry();let called=false;
 r.register(manifest,{execute:async()=>{called=true;return 1;}});
 const pending=r.execute('test',{}, {actorId:'a',environment:'browser',grants:['test']});
 r.retire('test');await assert.rejects(pending,/cancelled or timed out/);await new Promise(resolve=>setImmediate(resolve));assert.equal(called,false);
});


test('connector input, output and authorization context are detached snapshots',async()=>{
 const r=new ConnectorRegistry();let adapterOutput,adapterContext;
 r.register(manifest,{execute:async(input,context)=>{adapterContext=context;input.nested.value='adapter';context.grants.push('extra');adapterOutput={nested:{value:'output'},ignored:undefined};return adapterOutput;}});
 const input={nested:{value:'original'},ignored:undefined},grants=['test'];
 const result=await r.execute('test',input,{actorId:'a',environment:'browser',grants,hostSecret:'must-not-cross'});
 assert.deepEqual(input,{nested:{value:'original'},ignored:undefined});assert.deepEqual(grants,['test']);
 assert.equal('hostSecret' in adapterContext,false);assert.equal(adapterContext.actorId,'a');assert.equal(adapterContext.environment,'browser');
 assert.deepEqual(result,{nested:{value:'output'}});adapterOutput.nested.value='changed';assert.equal(result.nested.value,'output');
});

test('trusted dispatch authorization is checked without passing it to the adapter',async()=>{
 const r=new ConnectorRegistry();let calls=0,adapterContext;
 r.register(manifest,{execute:async(_input,context)=>{calls++;adapterContext=context;return true;}});
 const base={actorId:'a',environment:'browser',grants:['test']};
 await assert.rejects(r.execute('test',{}, {...base,authorize:()=>false}),/denied/);
 await assert.rejects(r.execute('test',{}, {...base,authorize:()=>{throw new Error('private');}}),error=>error.message==='Access denied');
 const controller=new AbortController();await assert.rejects(r.execute('test',{}, {...base,signal:controller.signal,authorize:()=>{controller.abort();return true;}}),/cancelled/);
 assert.equal(calls,0);assert.equal(await r.execute('test',{}, {...base,authorize:()=>true}),true);assert.equal('authorize' in adapterContext,false);
});

test('connector enforces limits on the same serialized input the adapter receives',async()=>{
 const r=new ConnectorRegistry({maxInputBytes:30});let received;
 r.register(manifest,{execute:async input=>{received=input;return true;}});
 const input={toJSON(){return {visible:'bounded'};},hidden:'x'.repeat(1000)};
 assert.equal(await r.execute('test',input,{actorId:'a',environment:'browser',grants:['test']}),true);
 assert.deepEqual(received,{visible:'bounded'});
});

test('input serialization cannot alter the adapter authorization snapshot',async()=>{
 const r=new ConnectorRegistry(),grants=['test'];let received;
 r.register(manifest,{execute:async(_input,context)=>{received=context.grants;return true;}});
 assert.equal(await r.execute('test',{toJSON(){grants.push('extra');return {};}},{actorId:'a',environment:'browser',grants}),true);
 assert.deepEqual(received,['test']);
});

test('cancellation or retirement during serialization prevents dispatch without leaking capacity',async()=>{
 const r=new ConnectorRegistry({maxConcurrent:1});let calls=0;
 r.register(manifest,{execute:async()=>{calls++;return true;}});
 r.register({id:'other',version:1,environment:'browser'},{execute:async()=>true});
 const context={actorId:'a',environment:'browser',grants:['test','other']},controller=new AbortController();
 await assert.rejects(r.execute('test',{toJSON(){controller.abort();return {};}},{...context,signal:controller.signal}),/cancelled/);
 assert.equal(calls,0);assert.equal(await r.execute('other',{},context),true);
 await assert.rejects(r.execute('test',{}, {...context,signal:{aborted:false}}),/cancellation signal/);
 assert.equal(await r.execute('other',{},context),true);
 await assert.rejects(r.execute('test',{toJSON(){r.retire('test');return {};}},context),/unavailable/);
 assert.equal(calls,0);assert.equal(await r.execute('other',{},context),true);
});

test('version 2 operations enforce trusted grants and detached input and output schemas',async()=>{
 const r=new ConnectorRegistry();let calls=0,seenContext;
 const operation={id:'search',description:'Find an item',effect:'read-only',inputSchema:{type:'object',properties:{query:{type:'string',maxLength:8}},required:['query'],additionalProperties:false},outputSchema:{type:'object',properties:{count:{type:'integer',minimum:0}},required:['count'],additionalProperties:false}};
 const context={actorId:'a',environment:'browser',grants:['test'],operationGrants:['search']};
 r.register({...manifest,version:2,implementationRevision:'fixture-v1',operations:[operation]},{execute:async(input,ctx)=>{calls++;seenContext=ctx;return {count:input.query==='bad'? -1:1};}});
 operation.inputSchema.properties.query.maxLength=100;
 const listed=r.list();listed[0].operations[0].inputSchema.properties.query.maxLength=100;
 assert.equal(r.list()[0].operations[0].inputSchema.properties.query.maxLength,8);
 await assert.rejects(r.execute('test',{query:'ok'},context),/denied/);
 await assert.rejects(r.executeOperation('test','search',{query:'ok'},{...context,operationGrants:[]}),/denied/);
 await assert.rejects(r.executeOperation('test','missing',{query:'ok'},{...context,operationGrants:['missing']}),/unavailable/);
 await assert.rejects(r.executeOperation('test','search',{query:'too long for limit'},context),/input/);
 await assert.rejects(r.executeOperation('test','search',{query:'ok',extra:true},context),/input/);
 assert.equal(calls,0);
 assert.deepEqual(await r.executeOperation('test','search',{query:'ok'},context),{count:1});
 assert.equal(seenContext.operationId,'search');assert.equal('operationGrants' in seenContext,false);
 await assert.rejects(r.executeOperation('test','search',{query:'bad'},context),/output/);
});

test('version 2 rejects unsafe, malformed and oversized schemas at registration',()=>{
 const valid={id:'run',description:'Run',effect:'unknown',inputSchema:{type:'object'},outputSchema:{type:'object'}};
 for(const operation of [
  {...valid,inputSchema:undefined},{...valid,outputSchema:{type:'invalid'}},
  {...valid,inputSchema:{$async:true,type:'object'}},{...valid,inputSchema:{$ref:'https://example.com/schema'}},
  {...valid,inputSchema:{type:'object',description:'x'.repeat(16384)}}
 ])assert.throws(()=>new ConnectorRegistry().register({...manifest,version:2,implementationRevision:'fixture-v1',operations:[operation]}),/Invalid connector operation schema/);
 assert.throws(()=>new ConnectorRegistry().register({...manifest,version:2,implementationRevision:'fixture-v1',operations:[]}),/Invalid connector operations/);
});


test('declared connector schema formats are enforced',async()=>{
 const registry=new ConnectorRegistry();let calls=0;
 registry.register({...manifest,version:2,implementationRevision:'fixture-v1',operations:[{id:'run',description:'Run',effect:'unknown',inputSchema:{type:'string',format:'email'},outputSchema:{type:'boolean'}}]},{execute:async()=>{calls++;return true;}});
 const context={actorId:'a',environment:'browser',grants:['test'],operationGrants:['run']};
 await assert.rejects(registry.executeOperation('test','run','not an email',context),/input/);assert.equal(calls,0);
 assert.equal(await registry.executeOperation('test','run','fixture@example.com',context),true);
});
