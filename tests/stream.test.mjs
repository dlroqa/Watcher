import test from 'node:test';
import assert from 'node:assert/strict';
import {readChatStream} from '../web/stream.js';
function stream(chunks){return new ReadableStream({start(controller){for(const c of chunks)controller.enqueue(new TextEncoder().encode(c));controller.close();}});}
test('stream parser handles split events and completion',async()=>{
  const values=[];
  const result=await readChatStream(stream(['data: {"choices":[{"delta":{"content":"Hel','lo"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"!"}}]}\n\n','data: [DONE]\n\n']),x=>values.push(x));
  assert.equal(result,'Hello!');assert.deepEqual(values,['Hello','Hello!']);
});
test('stream parser rejects truncated and error streams',async()=>{
  await assert.rejects(readChatStream(stream(['data: {"choices":[]}\n\n']),()=>{}),/before completion/);
  await assert.rejects(readChatStream(stream(['data: {"error":{"message":"bad"}}\n\n']),()=>{}),/stream error/);
});
test('stream parser accepts CR, LF and split CRLF event boundaries',async()=>{
  const values=[];
  const result=await readChatStream(stream([': comment\rdata: {"choices":[{"delta":{"content":"A"}}]}\r\r','data: {"choices":[{"delta":{"content":"B"}}]}\r','\n\r','\ndata: [DONE]\r\r']),value=>values.push(value));
  assert.equal(result,'AB');assert.deepEqual(values,['A','AB']);
});
test('stream parser waits for asynchronous checkpoints before completing',async()=>{
  let release,started;
  const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;});
  let completed=false;
  const result=readChatStream(stream(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: [DONE]\n\n']),async()=>{started();await gate;}).then(value=>{completed=true;return value;});
  await entered;assert.equal(completed,false);release();assert.equal(await result,'partial');
});
test('a malformed event cancels the remaining stream',async()=>{
  let cancelled=false;
  const source=new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('data: not-json\n\n'));},cancel(){cancelled=true;}});
  await assert.rejects(readChatStream(source,()=>{}));
  assert.equal(cancelled,true);
});
