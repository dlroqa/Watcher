import test from 'node:test';
import assert from 'node:assert/strict';
import {ConnectorRegistry} from '../packages/core/registry.mjs';
const manifest = {id:'test',version:1,environment:'browser'};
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
