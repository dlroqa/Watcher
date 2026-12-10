import test from 'node:test';
import assert from 'node:assert/strict';
import {createMcpClient} from '../server/mcp-client.mjs';

function fixture(handler){
  const calls=[];
  const transport={request:async(message,options)=>{calls.push({message,options});return {jsonrpc:'2.0',id:message.id,result:await handler(message)};},notify:async(message,options)=>{calls.push({message,options});}};
  return {client:createMcpClient(transport),calls};
}
const initialization={protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}};

test('MCP lifecycle negotiates capabilities, discovers paginated tools and calls a tool',async()=>{
  const {client,calls}=fixture(message=>{
    if(message.method==='initialize')return initialization;
    if(message.method==='tools/list')return message.params.cursor?{tools:[{name:'second',inputSchema:{type:'object'}}]}:{tools:[{name:'first',inputSchema:{type:'object'}}],nextCursor:'next'};
    return {content:[{type:'text',text:'ok'}]};
  });
  await assert.rejects(client.listTools(),/not initialized/);
  await client.initialize();
  assert.deepEqual((await client.listTools()).map(tool=>tool.name),['first','second']);
  assert.equal((await client.callTool('first',{value:1})).content[0].text,'ok');
  assert.deepEqual(calls.map(call=>call.message.method),['initialize','notifications/initialized','tools/list','tools/list','tools/call']);
  assert.equal(calls[1].options.protocolVersion,'2025-11-25');
  assert.equal(calls[2].options.protocolVersion,'2025-11-25');
});

test('MCP negotiates the supported earlier version for notification and tool requests',async()=>{
  const {client,calls}=fixture(message=>message.method==='initialize'?{...initialization,protocolVersion:'2025-06-18'}:message.method==='tools/list'?{tools:[]}:{content:[]});
  await client.initialize();await client.listTools();await client.callTool('fixture',{});
  assert.equal(calls[0].message.params.protocolVersion,'2025-11-25');
  assert.deepEqual(calls.slice(1).map(call=>call.options.protocolVersion),['2025-06-18','2025-06-18','2025-06-18']);await client.close();
});

test('MCP rejects unsupported negotiation, absent capabilities, repeated cursors and malformed replies',async()=>{
  const bad=fixture(()=>({...initialization,protocolVersion:'unknown'}));
  await assert.rejects(bad.client.initialize(),/Unsupported/);
  const absent=fixture(()=>({...initialization,capabilities:{}}));await absent.client.initialize();
  await assert.rejects(absent.client.listTools(),/does not support/);
  const repeated=fixture(message=>message.method==='initialize'?initialization:{tools:[],nextCursor:'same'});await repeated.client.initialize();
  await assert.rejects(repeated.client.listTools(),/cursor/);
  const malformed=createMcpClient({request:async()=>({jsonrpc:'2.0',id:999,result:{}}),notify:async()=>{}});
  await assert.rejects(malformed.initialize(),/Invalid MCP response/);
});

test('tool-level error status survives the protocol layer',async()=>{
  const result={isError:true,content:[{type:'text',text:'synthetic tool error'}]};
  const {client}=fixture(message=>message.method==='initialize'?initialization:result);await client.initialize();
  assert.deepEqual(await client.callTool('fixture',{}),result);
  const invalid=fixture(message=>message.method==='initialize'?initialization:{isError:'yes',content:[]});await invalid.client.initialize();
  await assert.rejects(invalid.client.callTool('fixture',{}),/Invalid MCP tool result/);
});

test('MCP refuses duplicate tools, invalid calls and server errors',async()=>{
  const duplicate=fixture(message=>message.method==='initialize'?initialization:{tools:[{name:'x',inputSchema:{}},{name:'x',inputSchema:{}}]});await duplicate.client.initialize();
  await assert.rejects(duplicate.client.listTools(),/Invalid MCP tool/);
  await assert.rejects(duplicate.client.callTool('bad name',{}),/Invalid MCP tool call/);
  const serverError=createMcpClient({request:async(message)=>({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:'secret details'}}),notify:async()=>{}});
  await assert.rejects(serverError.initialize(),error=>error.message==='MCP server returned an error');
});

test('MCP accepts an omitted tool description but rejects malformed descriptions',async()=>{
  const valid=fixture(message=>message.method==='initialize'?initialization:{tools:[{name:'fixture',inputSchema:{type:'object'}}]});await valid.client.initialize();assert.equal((await valid.client.listTools()).length,1);await valid.client.close();
  for(const description of [null,42,{},['private-fixture']]){
    const invalid=fixture(message=>message.method==='initialize'?initialization:{tools:[{name:'fixture',description,inputSchema:{type:'object'}}]});await invalid.client.initialize();
    await assert.rejects(invalid.client.listTools(),error=>/Invalid MCP tool/.test(error.message)&&!error.message.includes('private-fixture'));await invalid.client.close();
  }
});


test('closing during initialization signals cancellation and cannot reopen the client',async()=>{
  let started,release,signal,notified=false,closes=0;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const client=createMcpClient({request:async(message,options)=>{signal=options.signal;started();await gate;return {jsonrpc:'2.0',id:message.id,result:initialization};},notify:async()=>{notified=true;},close:async()=>{closes++;}});
  const pending=client.initialize();await ready;await Promise.all([client.close(),client.close()]);assert.equal(signal.aborted,true);release();
  await assert.rejects(pending,/closed|cancelled/);assert.equal(notified,false);assert.equal(closes,1);
  await assert.rejects(client.initialize(),/closed/);await assert.rejects(client.listTools(),/closed/);
});

test('closing an active tool call suppresses a late result even if transport ignores cancellation',async()=>{
  let started,release,signal;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const client=createMcpClient({request:async(message,options)=>{if(message.method==='initialize')return {jsonrpc:'2.0',id:message.id,result:initialization};signal=options.signal;started();await gate;return {jsonrpc:'2.0',id:message.id,result:{content:[{type:'text',text:'late secret'}]}};},notify:async()=>{}});
  await client.initialize();const pending=client.callTool('fixture',{});await ready;await client.close();assert.equal(signal.aborted,true);release();
  await assert.rejects(pending,error=>/closed|cancelled/.test(error.message)&&!error.message.includes('late secret'));
  await assert.rejects(client.callTool('fixture',{}),/closed/);
});

test('caller cancellation suppresses a late transport response',async()=>{
  let started,release,signal;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const client=createMcpClient({request:async(message,options)=>{signal=options.signal;started();await gate;return {jsonrpc:'2.0',id:message.id,result:initialization};},notify:async()=>{}});
  const controller=new AbortController(),pending=client.initialize(controller.signal);await ready;controller.abort();assert.equal(signal.aborted,true);release();await assert.rejects(pending,/cancelled/);await client.close();
});

test('closing during initialized notification prevents the client becoming ready',async()=>{
  let started,release,signal;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const client=createMcpClient({request:async(message)=>({jsonrpc:'2.0',id:message.id,result:initialization}),notify:async(_message,options)=>{signal=options.signal;started();await gate;}});
  const pending=client.initialize();await ready;await client.close();assert.equal(signal.aborted,true);release();await assert.rejects(pending,/closed|cancelled/);await assert.rejects(client.listTools(),/closed/);
});

test('failed MCP initialization closes once and cannot reuse a possibly created session',async()=>{
  for(const phase of ['request','negotiation','notification']){
    let requests=0,notifications=0,closes=0;
    const transport={request:async(message)=>{requests++;if(phase==='request')throw new Error('request failed');return {jsonrpc:'2.0',id:message.id,result:phase==='negotiation'?{...initialization,protocolVersion:'invalid'}:initialization};},notify:async()=>{notifications++;if(phase==='notification')throw new Error('notification failed');},close:async()=>{closes++;throw new Error('cleanup failed');}};
    const client=createMcpClient(transport);
    await assert.rejects(client.initialize(),error=>/request failed|Unsupported|notification failed/.test(error.message)&&!error.message.includes('cleanup'));
    assert.equal(closes,1);await assert.rejects(client.initialize(),/closed/);assert.equal(requests,1);
    assert.equal(notifications,phase==='notification'?1:0);await assert.rejects(client.close(),/cleanup failed/);assert.equal(closes,1);
  }
});

test('MCP tool output declarations and structured results must be objects',async()=>{
  for(const outputSchema of [null,[],42,'invalid']){
    const {client}=fixture(message=>message.method==='initialize'?initialization:{tools:[{name:'fixture',inputSchema:{type:'object'},outputSchema}]});await client.initialize();await assert.rejects(client.listTools(),/Invalid MCP tool/);await client.close();
  }
  for(const structuredContent of [null,[],42,'invalid']){
    const {client}=fixture(message=>message.method==='initialize'?initialization:{content:[],structuredContent});await client.initialize();await assert.rejects(client.callTool('fixture',{}),/Invalid MCP tool result/);await client.close();
  }
});
