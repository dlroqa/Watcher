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


test('stream parser decodes split UTF-8 and accepts role and usage events',async()=>{
  const bytes=new TextEncoder().encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\ndata: {"choices":[{"delta":{"content":"café"}}]}\n\ndata: {"choices":[],"usage":{"total_tokens":3}}\n\ndata: [DONE]\n\n');
  const split=bytes.indexOf(0xc3)+1;
  const input=new ReadableStream({start(controller){controller.enqueue(bytes.slice(0,split));controller.enqueue(bytes.slice(split));controller.close();}});
  assert.equal(await readChatStream(input,()=>{}),'café');
});

test('stream parser rejects malformed UTF-8 and sanitized malformed events',async()=>{
  const malformed=new ReadableStream({start(controller){controller.enqueue(new Uint8Array([0x64,0x61,0x74,0x61,0x3a,0x20,0xff,0x0a,0x0a]));controller.close();}});
  await assert.rejects(readChatStream(malformed,()=>{}),/invalid UTF-8/);
  for(const event of ['not-json private-fixture','null','[]'])await assert.rejects(readChatStream(stream([`data: ${event}\n\n`]),()=>{}),error=>/invalid stream event/.test(error.message)&&!error.message.includes('private-fixture'));
  await assert.rejects(readChatStream(stream(['data: {"choices":[{"delta":{"content":[{"text":"fixture"}]}}]}\n\ndata: [DONE]\n\n']),()=>{}),/unsupported non-text/);
});


test('stream parser rejects malformed choice structures and empty completed output',async()=>{
  for(const event of [{},{choices:'invalid'},{choices:[null]},{choices:[{}]},{choices:[{delta:'invalid'}]},{choices:[{delta:{tool_calls:{name:'private-fixture'}}}]}]){
    const values=[],input=stream(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',`data: ${JSON.stringify(event)}\n\n`,'data: [DONE]\n\n']);
    await assert.rejects(readChatStream(input,value=>values.push(value)),error=>/invalid stream event/.test(error.message)&&!error.message.includes('private-fixture'));
    assert.deepEqual(values,['partial']);
  }
  await assert.rejects(readChatStream(stream(['data: {"choices":[{"delta":{"role":"assistant"}}]}\n\ndata: [DONE]\n\n']),()=>{}),/no text/);
  assert.equal(await readChatStream(stream(['data: {"usage":{"total_tokens":2}}\n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n']),()=>{}),'ok');
});

test('streamed refusal text is preserved without exposing malformed fields',async()=>{
  const values=[];const input=stream(['data: {"choices":[{"delta":{"content":"","refusal":"I cannot "}}]}\n\n',
    'data: {"choices":[{"delta":{"refusal":"help with that."}}]}\n\n','data: {"choices":[{"delta":{"refusal":null},"finish_reason":"stop"}]}\n\n','data: [DONE]\n\n']);
  assert.equal(await readChatStream(input,value=>values.push(value)),'I cannot help with that.');assert.equal(values.at(-1),'I cannot help with that.');
  for(const delta of [{refusal:{secret:'private-fixture'}},{content:'text',refusal:'private-fixture'}]){
    await assert.rejects(readChatStream(stream([`data: ${JSON.stringify({choices:[{delta}]})}\n\n`,'data: [DONE]\n\n']),()=>{}),error=>!error.message.includes('private-fixture'));
  }
});

test('output limits and provider filtering preserve partial text as incomplete',async()=>{
  for(const reason of ['length','content_filter']){
    const seen=[];const input=stream([`data: ${JSON.stringify({choices:[{delta:{content:'partial'},finish_reason:reason}]})}\n\ndata: [DONE]\n\n`]);
    await assert.rejects(readChatStream(input,value=>seen.push(value)),reason==='length'?/output limit/:/filtered/);
    assert.deepEqual(seen,['partial']);
  }
});

test('provider tool requests are never mistaken for completed text',async()=>{
  for(const delta of [{tool_calls:[{index:0,function:{name:'sensitive-tool'}}]},{function_call:{name:'sensitive-tool'}}]){
    const data=JSON.stringify({choices:[{delta,finish_reason:null}]});
    await assert.rejects(readChatStream(stream([`data: ${data}\n\ndata: [DONE]\n\n`]),()=>{}),error=>/automatic tool execution is not available/.test(error.message)&&!error.message.includes('sensitive-tool'));
  }
  await assert.rejects(readChatStream(stream(['data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n']),()=>{}),/automatic tool execution/);
});


test('unrecognized and malformed finish reasons do not silently complete',async()=>{
  const seen=[];
  const unknown=JSON.stringify({choices:[{delta:{content:'partial'},finish_reason:'private-fixture'}]});
  await assert.rejects(readChatStream(stream([`data: ${unknown}\n\ndata: [DONE]\n\n`]),value=>seen.push(value)),error=>/unrecognized reason/.test(error.message)&&!error.message.includes('private-fixture'));
  assert.deepEqual(seen,['partial']);
  const malformed=JSON.stringify({choices:[{delta:{},finish_reason:{secret:'private-fixture'}}]});
  await assert.rejects(readChatStream(stream([`data: ${malformed}\n\n`]),()=>{}),error=>/invalid stream event/.test(error.message)&&!error.message.includes('private-fixture'));
});


test('ambiguous choices and unexpected roles cannot silently complete',async()=>{
  for(const [event,message] of [
    [{choices:[{index:0,delta:{content:'one'}},{index:1,delta:{content:'private-fixture'}}]},/multiple choices/],
    [{choices:[{index:1,delta:{content:'private-fixture'}}]},/unexpected choice/],
    [{choices:[{index:0,delta:{role:'private-fixture',content:'hidden'}}]},/unexpected role/],
    [{choices:[{index:'0',delta:{content:'private-fixture'}}]},/unexpected choice/]
  ]){
    const seen=[],input=stream(['data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n',`data: ${JSON.stringify(event)}\n\n`,'data: [DONE]\n\n']);
    await assert.rejects(readChatStream(input,value=>seen.push(value)),error=>message.test(error.message)&&!error.message.includes('private-fixture'));
    assert.deepEqual(seen,['partial']);
  }
  assert.equal(await readChatStream(stream(['data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"}}]}\n\ndata: [DONE]\n\n']),()=>{}),'ok');
});


test('a completed choice cannot resume, while subsequent usage is accepted',async()=>{
  const text='data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"stop"}]}\n\n';
  const usage='data: {"choices":[],"usage":{"total_tokens":1}}\n\n';
  const done='data: [DONE]\n\n',seen=[];
  assert.equal(await readChatStream(stream([text,usage,done]),()=>{}),'partial');
  await assert.rejects(readChatStream(stream([text,usage,'data: {"choices":[{"delta":{"content":"private-fixture"}}]}\n\n',done]),value=>seen.push(value)),error=>/after completion/.test(error.message)&&!error.message.includes('private-fixture'));
  assert.deepEqual(seen,['partial']);
});
