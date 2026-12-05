import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {mkdtempSync,rmSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createLocalEngineProxy} from '../server/local-engine-proxy.mjs';
import {createLocalInferenceTransport} from '../server/local-inference-transport.mjs';

test('socket proxy confines traffic to approved routes and loopback engine',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-proxy-')),socket=join(dir,'engine.sock'),seen=[];
  const engine=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;seen.push({method:req.method,url:req.url,authorization:req.headers.authorization,body});if(req.method==='GET'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'fixture'}]}));}else{res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: [DONE]\n\n');}});
  engine.listen(0,'127.0.0.1');await once(engine,'listening');const proxy=createLocalEngineProxy({socketPath:socket,port:engine.address().port});
  try{
    await proxy.listen();const transport=createLocalInferenceTransport({socketPath:socket});
    assert.deepEqual(await transport.discover(),['fixture']);
    const response=await transport({body:{model:'fixture',stream:true}});let text='';for await(const chunk of response)text+=chunk;assert.match(text,/\[DONE\]/);
    async function denied(path,headers={}){return await new Promise((resolve,reject)=>{const req=request({socketPath:socket,path,headers},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});}
    assert.equal(await denied('/private'),403);assert.equal(await denied('/v1/models?extra=1'),403);assert.equal(await denied('/v1/models',{authorization:'Bearer cloud-secret'}),403);
    assert.deepEqual(seen.map(x=>[x.method,x.url,x.authorization]),[['GET','/v1/models',undefined],['POST','/v1/chat/completions',undefined]]);
    chmodSync(dir,0o777);assert.throws(()=>createLocalEngineProxy({socketPath:join(dir,'other.sock'),port:1}),/not protected/);chmodSync(dir,0o700);
  }finally{proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('socket proxy rejects engine redirects and oversized model lists',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-proxy-limits-')),socket=join(dir,'engine.sock');let calls=0;
  const engine=createServer((_req,res)=>{if(++calls===1){res.writeHead(302,{location:'http://127.0.0.1:1/private'});res.end();}else{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[],padding:'x'.repeat(262145)}));}});
  engine.listen(0,'127.0.0.1');await once(engine,'listening');const proxy=createLocalEngineProxy({socketPath:socket,port:engine.address().port});
  try{await proxy.listen();const transport=createLocalInferenceTransport({socketPath:socket});await assert.rejects(transport.discover());await assert.rejects(transport.discover());assert.equal(calls,2);}
  finally{proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});
