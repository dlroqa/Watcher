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
