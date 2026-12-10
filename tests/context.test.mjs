import test from 'node:test';
import assert from 'node:assert/strict';
import {selectContext} from '../web/context.js';

test('context keeps the latest bounded suffix without changing local history',()=>{
  const history=Array.from({length:60},(_,i)=>({role:i%2?'assistant':'user',content:`message ${i}`}));
  const result=selectContext(history);
  assert.equal(result.messages.length,50);assert.equal(result.omitted,10);
  assert.equal(result.messages[0].content,'message 10');assert.equal(history.length,60);
});
test('context accounts for JSON escaping and does not silently truncate messages',()=>{
  const long={role:'assistant',content:'x'.repeat(16001)},last={role:'user',content:'\u0000'.repeat(16000)};
  const result=selectContext([{role:'user',content:'old'},long,last]);
  assert.deepEqual(result.messages,[last]);assert.equal(result.omitted,2);
  assert.ok(JSON.stringify(result.messages).length<=100000);
  assert.throws(()=>selectContext([long]),/too large/);
});
test('context marks incomplete assistant responses without mutating saved messages',()=>{
  const history=[{role:'user',content:'question'},{role:'assistant',content:'partial',status:'incomplete'},{role:'user',content:'continue'}];
  const result=selectContext(history);
  assert.equal(result.messages[1].content,'partial\n[Response was interrupted and is incomplete.]');
  assert.equal(history[1].content,'partial');
  assert.equal(result.messages[1].status,undefined);
  const oversized=selectContext([{role:'assistant',content:'x'.repeat(16000),status:'incomplete'},{role:'user',content:'continue'}]);
  assert.equal(oversized.omitted,1);assert.equal(oversized.messages.length,1);
});

test('recorded model selections remain local and are omitted from inference context',()=>{
  const history=[{role:'assistant',content:'answer',selectedModel:{provider:'local',modelId:'fixture',revision:'v2'}},{role:'user',content:'next'}];
  assert.deepEqual(selectContext(history).messages,[{role:'assistant',content:'answer'},{role:'user',content:'next'}]);
  assert.equal(history[0].selectedModel.revision,'v2');
});

test('model context limits select a bounded suffix and reject oversized latest messages',()=>{
  const history=[{role:'user',content:'old'},{role:'assistant',content:'previous'},{role:'user',content:'latest'}];
  const result=selectContext(history,{maxMessages:2,maxJsonChars:256});assert.deepEqual(result.messages,history.slice(1));assert.equal(result.omitted,1);assert.equal(history.length,3);
  assert.throws(()=>selectContext([{role:'user',content:'x'.repeat(300)}],{maxMessages:2,maxJsonChars:256}),/too large/);
  assert.throws(()=>selectContext(history,{maxMessages:0}),/Invalid model context/);
  assert.throws(()=>selectContext(history,{maxJsonChars:100001}),/Invalid model context/);
  const escaped=selectContext([{role:'user',content:'old'},{role:'user',content:'\u0000'.repeat(30)}],{maxMessages:50,maxJsonChars:256});
  assert.ok(JSON.stringify(escaped.messages).length<=256);
});

test('local byte bounds select a multilingual suffix without changing history',()=>{
  const history=Array.from({length:6},(_,i)=>({role:i%2?'assistant':'user',content:'界'.repeat(16000)}));
  const cloud=selectContext(history),local=selectContext(history,{maxJsonBytes:130000});
  assert.equal(cloud.messages.length,6);assert.ok(new TextEncoder().encode(JSON.stringify(cloud.messages)).length>130000);
  assert.equal(local.messages.length,2);assert.equal(local.omitted,4);assert.ok(new TextEncoder().encode(JSON.stringify(local.messages)).length<=130000);
  assert.equal(history.length,6);assert.throws(()=>selectContext(history,{maxJsonBytes:0}),/Invalid model context/);
});
