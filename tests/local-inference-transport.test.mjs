import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync,chmodSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createLocalInferenceTransport,MAX_LOCAL_REQUEST_BYTES,maxLocalMessagesBytes} from '../server/local-inference-transport.mjs';
import {formatChatRequest} from '../server/openai-provider.mjs';

test('local message budget reserves UTF-8 model and output-field overhead',()=>{
  for(const model of ['fixture','模型/fixture']){
    const budget=maxLocalMessagesBytes(model),empty=[{role:'user',content:''}],filler=budget-Buffer.byteLength(JSON.stringify(empty));
    const messages=[{role:'user',content:'x'.repeat(filler)}];assert.equal(Buffer.byteLength(JSON.stringify(messages)),budget);
    for(const outputLimitParameter of ['max_tokens','max_completion_tokens','none']){
      const body=formatChatRequest({model,messages,outputLimitParameter,maxOutputTokens:8192});
      assert.ok(Buffer.byteLength(JSON.stringify(body))<=MAX_LOCAL_REQUEST_BYTES);
      if(outputLimitParameter==='max_completion_tokens')assert.equal(Buffer.byteLength(JSON.stringify(body)),MAX_LOCAL_REQUEST_BYTES);
    }
  }
});

test('operator socket confines local inference to the fixed path without credentials',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-local-')),path=join(dir,'engine.sock');let request;
  const server=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;request={path:req.url,headers:req.headers,body:JSON.parse(body)};res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: [DONE]\n\n');});
  try{
    server.listen(path);await once(server,'listening');
    const transport=createLocalInferenceTransport({socketPath:path});
    const stream=await transport({body:{model:'fixture',stream:true},credential:'cloud-secret-must-not-leak'});let data='';for await(const chunk of stream)data+=chunk;
    assert.match(data,/\[DONE\]/);assert.equal(request.path,'/v1/chat/completions');assert.equal(request.headers.authorization,undefined);
    assert.deepEqual(request.body,{model:'fixture',stream:true});
    await assert.rejects(transport({body:{input:'x'.repeat(131073)}}),/limit/);
    chmodSync(dir,0o777);await assert.rejects(transport({body:{}}),/not protected/);chmodSync(dir,0o700);
    const alias=join(dir,'alias.sock');symlinkSync(path,alias);
    await assert.rejects(createLocalInferenceTransport({socketPath:alias})({body:{}}),/not protected/);
  }finally{await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('local transport refuses redirects and propagates cancellation',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-local-')),path=join(dir,'engine.sock');let received;
  const started=new Promise(resolve=>{received=resolve;});let count=0;
  const server=createServer((req,res)=>{count++;if(count===1){res.writeHead(302,{location:'http://127.0.0.1:1/'});res.end();}else received();});
  try{
    server.listen(path);await once(server,'listening');const transport=createLocalInferenceTransport({socketPath:path,timeoutMs:1000,totalTimeoutMs:2000});
    await assert.rejects(transport({body:{}}),/returned an error/);
    const controller=new AbortController(),pending=transport({body:{},signal:controller.signal});await started;controller.abort();await assert.rejects(pending);assert.equal(count,2);
    await assert.rejects(transport({body:{}}),/timed out|deadline/i);assert.equal(count,3);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('model discovery rejects malformed and oversized responses',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-discovery-')),path=join(dir,'engine.sock');let calls=0;
  const server=createServer((req,res)=>{assert.equal(req.url,'/v1/models');assert.equal(req.headers.authorization,undefined);res.writeHead(200,{'content-type':'application/json'});res.end(++calls===1?'not-json':JSON.stringify({data:[],padding:'x'.repeat(262145)}));});
  try{server.listen(path);await once(server,'listening');const transport=createLocalInferenceTransport({socketPath:path});await assert.rejects(transport.discover());await assert.rejects(transport.discover(),/limit/);}
  finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});}
});
