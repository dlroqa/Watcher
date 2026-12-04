import test from 'node:test';
import assert from 'node:assert/strict';
import {ConnectorRegistry} from '../packages/core/registry.mjs';
const manifest = {id:'test',version:1,environment:'browser'};
test('duplicate registration rejected',()=>{const r=new ConnectorRegistry();r.register(manifest);assert.throws(()=>r.register(manifest));});
test('unimplemented connector fails closed',async()=>{const r=new ConnectorRegistry();r.register(manifest);await assert.rejects(r.execute('test',{},{}),/unavailable/);});
test('wrong environment or missing grant rejected',async()=>{const r=new ConnectorRegistry();r.register(manifest,{execute:async()=>1});await assert.rejects(r.execute('test',{}, {actorId:'a',environment:'server',grants:['test']}),/denied/);await assert.rejects(r.execute('test',{}, {actorId:'a',environment:'browser',grants:[]}),/denied/);});
test('authorized connector executes',async()=>{const r=new ConnectorRegistry();r.register(manifest,{execute:async x=>x});assert.equal(await r.execute('test',42,{actorId:'a',environment:'browser',grants:['test']}),42);});
