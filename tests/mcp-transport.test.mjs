import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createMcpTransport} from '../server/mcp-transport.mjs';
import {createMcpClient} from '../server/mcp-client.mjs';

test('MCP HTTPS transport pins TLS, preserves sessions and handles JSON and SSE',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-'));let server;
  try{
    const key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=mcp.test','-addext','subjectAltName=DNS:mcp.test'],{stdio:'ignore'});
    const ca=readFileSync(cert),seen=[];let closed;
    server=createServer({key:readFileSync(key),cert:ca},async(req,res)=>{
      if(req.method==='DELETE'){closed={session:req.headers['mcp-session-id'],version:req.headers['mcp-protocol-version'],authorization:req.headers.authorization};res.writeHead(204);res.end();return;}
      let body='';for await(const chunk of req)body+=chunk;
      const message=JSON.parse(body);seen.push({url:req.url,method:message.method,headers:req.headers,servername:req.socket.servername});
      if(req.url==='/redirect'){res.writeHead(302,{location:'/target'});res.end();return;}
      if(req.url==='/large'){res.writeHead(200,{'content-type':'application/json'});res.end('x'.repeat(1000));return;}
      if(req.url.startsWith('/mixed-')){
        const endings={'/mixed-lf-cr':'\n\r','/mixed-crlf-cr':'\r\n\r','/mixed-cr-crlf':'\r\r\n','/mixed-lf-crlf':'\n\r\n','/mixed-cr-cr':'\r\r'};
        res.writeHead(200,{'content-type':'text/event-stream'});
        const fragments=[': keepalive\r','\n\r','\n','data: {"jsonrpc":"2.0",\r','\n',`data: "id":${message.id},"result":{"ok":true}}`,...endings[req.url]];
        for(const fragment of fragments){res.write(fragment);await new Promise(resolve=>setImmediate(resolve));}res.end();return;
      }
      if(req.url==='/sse-server-request'){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: {"jsonrpc":"2.0","id":99,"method":"unexpected"}\n\n');return;}
      if(req.url==='/sse-invalid-utf8'){res.writeHead(200,{'content-type':'text/event-stream'});res.end(Buffer.from([0x64,0x61,0x74,0x61,0x3a,0x20,0xff,0x0a,0x0a]));return;}
      if(req.url==='/bad-initialize'){res.writeHead(200,{'content-type':'application/json','mcp-session-id':'bad-body-session'});res.end('{');return;}
      if(req.url==='/stalled-initialize'){res.writeHead(200,{'content-type':'application/json','mcp-session-id':'stalled-session'});res.flushHeaders();return;}
      if(req.url==='/slow'){return;}
      if(message.method==='notifications/initialized'){res.writeHead(202);res.end();return;}
      if(message.method==='initialize'){
        res.writeHead(200,{'content-type':'application/json','mcp-session-id':'test-session'});
        res.end(JSON.stringify({jsonrpc:'2.0',id:message.id,result:{protocolVersion:req.url==='/old'?'2025-06-18':'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}}));return;
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write(': keepalive\r\n\r\n');
      res.end(`data: ${JSON.stringify({jsonrpc:'2.0',id:message.id,result:{tools:[{name:'demo',inputSchema:{type:'object'}}]}})}\r\n\r\n`);
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const port=server.address().port,deps={ca,resolveEndpoint:async value=>({url:new URL(value),address:'127.0.0.1'})};
    const endpoint=`https://mcp.test:${port}/mcp`,client=createMcpClient(createMcpTransport(endpoint,{credential:'fixture-secret'},deps));
    await client.initialize();assert.equal((await client.listTools())[0].name,'demo');
    assert.deepEqual(seen.map(item=>item.method),['initialize','notifications/initialized','tools/list']);
    assert.equal(seen[0].headers.authorization,'Bearer fixture-secret');assert.equal(seen[0].servername,'mcp.test');
    assert.equal(seen[1].headers['mcp-session-id'],'test-session');assert.equal(seen[2].headers['mcp-protocol-version'],'2025-11-25');
    await client.close();assert.deepEqual(closed,{session:'test-session',version:'2025-11-25',authorization:'Bearer fixture-secret'});
    const old=createMcpClient(createMcpTransport(`https://mcp.test:${port}/old`,{credential:'fixture-secret'},deps));await old.initialize();await old.listTools();
    assert.equal(seen.at(-1).headers['mcp-protocol-version'],'2025-06-18');await old.close();assert.deepEqual(closed,{session:'test-session',version:'2025-06-18',authorization:'Bearer fixture-secret'});
    const bad=createMcpClient(createMcpTransport(`https://mcp.test:${port}/bad-initialize`,{credential:'fixture-secret'},deps));
    await assert.rejects(bad.initialize(),/Invalid MCP JSON/);await bad.close();
    assert.deepEqual(closed,{session:'bad-body-session',version:undefined,authorization:'Bearer fixture-secret'});
    const stalled=createMcpClient(createMcpTransport(`https://mcp.test:${port}/stalled-initialize`,{credential:'fixture-secret',timeoutMs:250},deps));
    await assert.rejects(stalled.initialize(),/abort|deadline/i);await stalled.close();
    assert.deepEqual(closed,{session:'stalled-session',version:undefined,authorization:'Bearer fixture-secret'});
    const message={jsonrpc:'2.0',id:1,method:'initialize'};
    for(const ending of ['lf-cr','crlf-cr','cr-crlf','lf-crlf','cr-cr']){
      const result=await createMcpTransport(`https://mcp.test:${port}/mixed-${ending}`,{},deps).request(message);
      assert.deepEqual(result,{jsonrpc:'2.0',id:1,result:{ok:true}},ending);
    }
    await assert.rejects(createMcpTransport(`https://mcp.test:${port}/sse-server-request`,{},deps).request(message),/server requests are not supported/);
    await assert.rejects(createMcpTransport(`https://mcp.test:${port}/sse-invalid-utf8`,{},deps).request(message),/encoded data|encoding|utf-8/i);
    await assert.rejects(createMcpTransport(`https://mcp.test:${port}/redirect`,{},deps).request(message),/HTTP 302/);
    assert.equal(seen.some(item=>item.url==='/target'),false);
    await assert.rejects(createMcpTransport(`https://mcp.test:${port}/large`,{maxResponseBytes:100},deps).request(message),/limit exceeded/);
    await assert.rejects(createMcpTransport(`https://other.test:${port}/mcp`,{},deps).request(message),/certificate|hostname|altname/i);
    const prior=process.env.NODE_TLS_REJECT_UNAUTHORIZED;process.env.NODE_TLS_REJECT_UNAUTHORIZED='0';
    try{await assert.rejects(createMcpTransport(`https://other.test:${port}/mcp`,{},deps).request(message),/certificate|hostname|altname/i);}
    finally{if(prior===undefined)delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;else process.env.NODE_TLS_REJECT_UNAUTHORIZED=prior;}
    await assert.rejects(createMcpTransport(`https://mcp.test:${port}/slow`,{timeoutMs:50},deps).request(message),/abort|deadline/i);
  }finally{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}rmSync(dir,{recursive:true,force:true});}
});

test('MCP transport rejects credentials that cannot be sent safely in HTTP headers',()=>{
  for(const credential of ['bad\u0000token','bad\u0001token','bad\u007ftoken','bad🙂token','x'.repeat(4097)])assert.throws(()=>createMcpTransport('https://mcp.test',{credential}),error=>error.message==='Invalid MCP credential');
});

test('MCP deadline interrupts DNS and cancellation stops a request',async()=>{
  const dependencies={resolveEndpoint:()=>new Promise(()=>{})},message={jsonrpc:'2.0',id:1,method:'initialize'};
  await assert.rejects(createMcpTransport('https://mcp.test',{timeoutMs:30},dependencies).request(message),/deadline/);
  const controller=new AbortController(),pending=createMcpTransport('https://mcp.test',{},dependencies).request(message,{signal:controller.signal});
  controller.abort(new Error('cancelled by user'));await assert.rejects(pending,/cancelled by user/);
});


test('closing the transport aborts pending resolution and prevents reuse',async()=>{
  let started;const entered=new Promise(resolve=>{started=resolve;});
  const dependencies={resolveEndpoint:()=>{started();return new Promise(()=>{});}},transport=createMcpTransport('https://mcp.test',{},dependencies);
  const pending=transport.request({jsonrpc:'2.0',id:1,method:'initialize'}),rejected=assert.rejects(pending,/transport closed/);await entered;
  await Promise.all([transport.close(),transport.close()]);await rejected;
  assert.throws(()=>transport.request({jsonrpc:'2.0',id:2,method:'tools/list'}),/closed/);
});
