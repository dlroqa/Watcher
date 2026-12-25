import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {createServer as createHttpsServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,chmodSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createLocalEngineProxy} from '../server/local-engine-proxy.mjs';
import {createLocalInferenceTransport} from '../server/local-inference-transport.mjs';

test('socket proxy confines traffic to approved routes and loopback engine',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-proxy-')),socket=join(dir,'engine.sock'),seen=[];
  const engine=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;seen.push({method:req.method,url:req.url,authorization:req.headers.authorization,body});if(req.method==='GET'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'fixture'}],has_more:true,next:'http://127.0.0.1/forbidden'}));}else{res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: [DONE]\n\n');}});
  engine.listen(0,'127.0.0.1');await once(engine,'listening');const proxy=createLocalEngineProxy({socketPath:socket,port:engine.address().port});
  try{
    await proxy.listen();const transport=createLocalInferenceTransport({socketPath:socket});
    assert.deepEqual(await transport.discover(),{models:['fixture'],hasMore:true,nextAfter:'fixture'});
    const response=await transport({body:{model:'fixture',stream:true}});let text='';for await(const chunk of response)text+=chunk;assert.match(text,/\[DONE\]/);
    async function denied(path,headers={}){return await new Promise((resolve,reject)=>{const req=request({socketPath:socket,path,headers},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});}
    assert.equal(await denied('/private'),403);assert.equal(await denied('/v1/models?extra=1'),403);assert.equal(await denied('/v1/models',{authorization:'Bearer cloud-secret'}),403);
    await assert.rejects(transport.embed({model:'fixture',input:'private note'}),/unavailable/);
    assert.deepEqual(seen.map(x=>[x.method,x.url,x.authorization]),[['GET','/v1/models',undefined],['POST','/v1/chat/completions',undefined]]);
    chmodSync(dir,0o777);assert.throws(()=>createLocalEngineProxy({socketPath:join(dir,'other.sock'),port:1}),/not protected/);chmodSync(dir,0o700);
  }finally{proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('proxy bounds concurrent socket operations and releases capacity after completion',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-proxy-concurrency-')),socket=join(dir,'engine.sock'),held=[];let entered;
  const ready=new Promise(resolve=>{entered=resolve;});
  const engine=createServer((_req,res)=>{held.push(res);if(held.length===2)entered();if(held.length>2){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[]}');}});
  engine.listen(0,'127.0.0.1');await once(engine,'listening');const proxy=createLocalEngineProxy({socketPath:socket,port:engine.address().port});
  const call=()=>new Promise((resolve,reject)=>{const req=request({socketPath:socket,path:'/v1/models'},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end();});
  try{
    await proxy.listen();const first=call(),second=call();await ready;
    assert.equal(await call(),429);assert.equal(held.length,2);
    held[0].writeHead(200,{'content-type':'application/json'});held[0].end('{"data":[]}');assert.equal(await Promise.race([first,second]),200);
    assert.equal(await call(),200);assert.equal(held.length,3);
    held[1].writeHead(200,{'content-type':'application/json'});held[1].end('{"data":[]}');assert.deepEqual(await Promise.all([first,second]),[200,200]);
  }finally{proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('client disconnect releases proxy capacity and cancels the upstream request',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-proxy-disconnect-')),socket=join(dir,'engine.sock');let entered,firstEntered,closed,calls=0,held;
  const firstReady=new Promise(resolve=>{firstEntered=resolve;}),ready=new Promise(resolve=>{entered=resolve;}),upstreamClosed=new Promise(resolve=>{closed=resolve;});
  const engine=createServer((_req,res)=>{calls++;if(calls===1){res.once('close',closed);firstEntered();return;}if(calls===2){held=res;entered();return;}res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[]}');});
  engine.listen(0,'127.0.0.1');await once(engine,'listening');const proxy=createLocalEngineProxy({socketPath:socket,port:engine.address().port});
  const call=()=>new Promise((resolve,reject)=>{const req=request({socketPath:socket,path:'/v1/models'},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end();});
  try{
    await proxy.listen();const cancelled=request({socketPath:socket,path:'/v1/models'});cancelled.on('error',()=>{});cancelled.end();await firstReady;const second=call();await ready;
    assert.equal(await call(),429);cancelled.destroy();await upstreamClosed;assert.equal(await call(),200);assert.equal(calls,3);
    held.writeHead(200,{'content-type':'application/json'});held.end('{"data":[]}');assert.equal(await second,200);
  }finally{proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('opt-in embeddings use only the fixed socket route with bounded validated output',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-embedding-proxy-')),socket=join(dir,'engine.sock'),seen=[];let calls=0;
  const engine=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;seen.push({url:req.url,headers:req.headers,body:JSON.parse(body)});res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(++calls===1?{data:[{index:0,embedding:[0.25,0.5]}]}:{data:[{index:0,embedding:[0,0]}]}));});
  engine.listen(0,'127.0.0.1');await once(engine,'listening');const proxy=createLocalEngineProxy({socketPath:socket,port:engine.address().port,enableEmbeddings:true});
  try{
    await proxy.listen();const transport=createLocalInferenceTransport({socketPath:socket});
    assert.deepEqual(await transport.embed({model:'fixture',input:'synthetic text',credential:'never-forward'}),[0.25,0.5]);
    assert.deepEqual(seen[0].body,{model:'fixture',input:'synthetic text'});assert.equal(seen[0].url,'/v1/embeddings');assert.equal(seen[0].headers.authorization,undefined);
    await assert.rejects(transport.embed({model:'fixture',input:'bad vector'}),/Invalid local embedding/);
    await assert.rejects(transport.embed({model:'fixture',input:'x'.repeat(16001)}),/Invalid/);assert.equal(calls,2);
  }finally{proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('private engine requires pinned private IP and verified TLS identity',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-private-proxy-')),socket=join(dir,'engine.sock'),key=join(dir,'key.pem'),cert=join(dir,'cert.pem');let seen;
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=engine.test','-addext','subjectAltName=DNS:engine.test'],{stdio:'ignore'});
  const ca=readFileSync(cert),engine=createHttpsServer({key:readFileSync(key),cert:ca},(req,res)=>{seen={authorization:req.headers.authorization,servername:req.socket.servername,url:req.url};res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'private-model'}]}));});
  engine.listen(0,'127.0.0.1');await once(engine,'listening');const port=engine.address().port;
  const target={address:'10.1.2.3',serverName:'engine.test',ca,token:'private-fixture-token'};
  const dependencies={testAddress:'127.0.0.1'};
  const proxy=createLocalEngineProxy({socketPath:socket,port,privateTarget:target},dependencies);
  try{
    for(const address of ['127.0.0.1','169.254.169.254','8.8.8.8','localhost','::1'])assert.throws(()=>createLocalEngineProxy({socketPath:socket,port,privateTarget:{...target,address}}),/Invalid private/);
    assert.throws(()=>createLocalEngineProxy({socketPath:socket,port,privateTarget:{...target,serverName:'127.0.0.1'}}),/Invalid private/);
    assert.throws(()=>createLocalEngineProxy({socketPath:socket,port,privateTarget:{...target,token:'bad\u0000token'}}),/Invalid private/);
    target.address='169.254.169.254';target.serverName='untrusted.test';target.token='changed';target.ca.fill(0);dependencies.testAddress='127.0.0.2';
    await proxy.listen();const transport=createLocalInferenceTransport({socketPath:socket});assert.deepEqual(await transport.discover(),{models:['private-model'],hasMore:null,nextAfter:null});
    assert.deepEqual(seen,{authorization:'Bearer private-fixture-token',servername:'engine.test',url:'/v1/models'});
  }finally{proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('private engine rejects an untrusted TLS identity',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-private-tls-')),socket=join(dir,'engine.sock'),key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=engine.test','-addext','subjectAltName=DNS:engine.test'],{stdio:'ignore'});
  const ca=readFileSync(cert),engine=createHttpsServer({key:readFileSync(key),cert:ca},(_req,res)=>res.end());engine.listen(0,'127.0.0.1');await once(engine,'listening');
  const proxy=createLocalEngineProxy({socketPath:socket,port:engine.address().port,privateTarget:{address:'192.168.1.8',serverName:'wrong.test',ca}},{testAddress:'127.0.0.1'});
  const prior=process.env.NODE_TLS_REJECT_UNAUTHORIZED;process.env.NODE_TLS_REJECT_UNAUTHORIZED='0';
  try{await proxy.listen();await assert.rejects(createLocalInferenceTransport({socketPath:socket}).discover());}
  finally{if(prior===undefined)delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;else process.env.NODE_TLS_REJECT_UNAUTHORIZED=prior;proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('socket proxy rejects engine redirects and oversized model lists',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-proxy-limits-')),socket=join(dir,'engine.sock');let calls=0;
  const engine=createServer((_req,res)=>{if(++calls===1){res.writeHead(302,{location:'http://127.0.0.1:1/private'});res.end();}else{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[],padding:'x'.repeat(262145)}));}});
  engine.listen(0,'127.0.0.1');await once(engine,'listening');const proxy=createLocalEngineProxy({socketPath:socket,port:engine.address().port});
  try{await proxy.listen();const transport=createLocalInferenceTransport({socketPath:socket});await assert.rejects(transport.discover());await assert.rejects(transport.discover());assert.equal(calls,2);}
  finally{proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});


test('a truncated engine response closes promptly and releases proxy capacity',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-proxy-truncated-')),socket=join(dir,'engine.sock');let calls=0,held,entered;const ready=new Promise(resolve=>{entered=resolve;});
  const engine=createServer((req,res)=>{req.resume();calls++;if(calls===1){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: partial\n\n');setTimeout(()=>res.destroy(),30);}else if(calls===2){held=res;entered();}else{res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[]}');}});
  engine.listen(0,'127.0.0.1');await once(engine,'listening');const proxy=createLocalEngineProxy({socketPath:socket,port:engine.address().port,timeoutMs:10000});
  const call=()=>new Promise((resolve,reject)=>{const req=request({socketPath:socket,path:'/v1/models'},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end();});
  try{
    await proxy.listen();const transport=createLocalInferenceTransport({socketPath:socket}),stream=await transport({body:{model:'fixture',stream:true}});const second=call();await ready;assert.equal(await call(),429);
    let timer;const ended=(async()=>{try{for await(const _chunk of stream){}return true;}catch{return true;}})();
    try{assert.equal(await Promise.race([ended,new Promise(resolve=>{timer=setTimeout(()=>resolve(false),2000);})]),true);}finally{clearTimeout(timer);}
    assert.equal(await call(),200);assert.equal(calls,3);held.writeHead(200,{'content-type':'application/json'});held.end('{"data":[]}');assert.equal(await second,200);
  }finally{proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});
