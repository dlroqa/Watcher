import test from 'node:test';
import assert from 'node:assert/strict';
import {isPublicIPv4,resolveProvider,openProviderStream,openProviderModels} from '../server/outbound.mjs';
import {createServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';

test('outbound addresses reject private, local and reserved IPv4 ranges',()=>{
  for(const ip of ['0.0.0.1','10.1.2.3','100.64.0.1','127.0.0.1','169.254.169.254','172.16.0.1','192.168.0.1','198.18.0.1','203.0.113.1','224.0.0.1','255.255.255.255','::1','::ffff:127.0.0.1']) assert.equal(isPublicIPv4(ip),false,ip);
  assert.equal(isPublicIPv4('8.8.8.8'),true);
});
test('HTTPS transport pins connection, verifies TLS and refuses redirects',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-tls-'));
  let server;
  try {
    const key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=provider.test','-addext','subjectAltName=DNS:provider.test'],{stdio:'ignore'});
    const ca=readFileSync(cert);let redirected=0,received,credentialHeaders;
    server=createServer({key:readFileSync(key),cert:ca},(request,response)=>{
      if(request.url==='/slow'){response.writeHead(200,{'content-type':'text/event-stream'});response.write('data: pending\n\n');return;}
      if(request.url==='/redirect'){response.writeHead(302,{location:'/target'});response.end();return;}
      if(request.url==='/target'){redirected++;response.end();return;}
      received={host:request.headers.host,authorization:request.headers.authorization,servername:request.socket.servername};credentialHeaders={api:request.headers['api-key'],x:request.headers['x-api-key']};
      response.writeHead(200,{'content-type':'text/event-stream'});response.end('data: [DONE]\n\n');
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const port=server.address().port,endpoint=`https://provider.test:${port}/chat`;
    const deps={ca,resolveEndpoint:async value=>({url:new URL(value),address:'127.0.0.1'})};
    const response=await openProviderStream(endpoint,{body:{stream:true},credential:'test-secret'},deps);
    let output='';for await(const chunk of response)output+=chunk;
    assert.match(output,/\[DONE\]/);assert.deepEqual(received,{host:`provider.test:${port}`,authorization:'Bearer test-secret',servername:'provider.test'});
    const anonymous=await openProviderStream(endpoint,{body:{stream:true}},deps);for await(const _chunk of anonymous){}assert.equal(received.authorization,undefined);
    for(const mode of ['api-key','x-api-key']){
      const stream=await openProviderStream(endpoint,{body:{},credential:'test-secret',authMode:mode},deps);for await(const _chunk of stream){}
      assert.equal(received.authorization,undefined);assert.deepEqual(credentialHeaders,{api:mode==='api-key'?'test-secret':undefined,x:mode==='x-api-key'?'test-secret':undefined});
      const keyless=await openProviderStream(endpoint,{body:{},authMode:mode},deps);for await(const _chunk of keyless){}assert.deepEqual(credentialHeaders,{api:undefined,x:undefined});
    }
    await assert.rejects(openProviderStream(endpoint,{body:{},credential:'secret',authMode:'arbitrary-header'},deps),/authentication mode/);
    for(const credential of ['bad\u0000key','bad\u0001key','bad\u007fkey','bad🙂key']){
      await assert.rejects(openProviderStream(endpoint,{body:{},credential},deps),error=>error.message==='Invalid provider credential');
      await assert.rejects(openProviderModels(endpoint,{credential},deps),error=>error.message==='Invalid provider credential');
    }

    await assert.rejects(openProviderStream(`https://provider.test:${port}/redirect`,{body:{},credential:'test-secret'},deps),/HTTP 302/);
    assert.equal(redirected,0);
    await assert.rejects(openProviderStream(`https://other.test:${port}/chat`,{body:{},credential:'test-secret'},deps),/certificate|hostname|altname/i);
    const slow=await openProviderStream(`https://provider.test:${port}/slow`,{body:{},credential:'test-secret',totalTimeoutMs:100},deps);
    await assert.rejects(async()=>{for await(const _chunk of slow){}},/abort|deadline/i);
  } finally {if(server)await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});}
});
test('provider deadline and client cancellation interrupt stalled DNS resolution',async()=>{
  const dependencies={resolveEndpoint:()=>new Promise(()=>{})};
  await assert.rejects(openProviderStream('https://provider.test',{body:{},credential:'key',totalTimeoutMs:30},dependencies),/deadline/);
  const controller=new AbortController();
  const request=openProviderStream('https://provider.test',{body:{},credential:'key',signal:controller.signal},dependencies);
  controller.abort(new Error('client stopped'));
  await assert.rejects(request,/client stopped/);
  await assert.rejects(openProviderModels('https://provider.test/v1/models',{credential:'key',totalTimeoutMs:30},dependencies),/deadline/);
  const discoveryController=new AbortController(),discovery=openProviderModels('https://provider.test/v1/models',{credential:'key',signal:discoveryController.signal},dependencies);
  discoveryController.abort(new Error('discovery stopped'));await assert.rejects(discovery,/discovery stopped/);
});
test('resolution rejects literals, mixed public/private answers and IPv6-only answers',async()=>{
  const resolver=answers=>async()=>answers;
  await assert.rejects(resolveProvider('https://127.0.0.1/',resolver([])));
  await assert.rejects(resolveProvider('http://example.com/',resolver([])));
  await assert.rejects(resolveProvider('https://example.com/',resolver([{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}])));
  await assert.rejects(resolveProvider('https://example.com/',resolver([{address:'2001:4860:4860::8888',family:6}])));
  assert.equal((await resolveProvider('https://example.com/v1',resolver([{address:'8.8.8.8',family:4}]))).address,'8.8.8.8');
});
test('model discovery pins TLS, limits responses and never follows redirects',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-models-tls-'));let server,seen,credentialHeaders,redirects=0;
  try{
    const key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=provider.test','-addext','subjectAltName=DNS:provider.test'],{stdio:'ignore'});
    const ca=readFileSync(cert);
    server=createServer({key:readFileSync(key),cert:ca},(req,res)=>{
      if(req.url==='/redirect'){res.writeHead(302,{location:'/target'});res.end();return;}
      if(req.url==='/target'){redirects++;res.end();return;}
      if(req.url==='/large'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[],padding:'x'.repeat(262145)}));return;}
      seen={method:req.method,authorization:req.headers.authorization,servername:req.socket.servername,url:req.url};credentialHeaders={api:req.headers['api-key'],x:req.headers['x-api-key']};res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'fixture'}],has_more:true,next:'https://private.invalid/secret'}));
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port,deps={ca,resolveEndpoint:async endpoint=>({url:new URL(endpoint),address:'127.0.0.1'})};
    assert.deepEqual(await openProviderModels(`https://provider.test:${port}/v1/models`,{credential:'fixture-key'},deps),{models:['fixture'],hasMore:true,nextAfter:'fixture'});
    assert.deepEqual(seen,{method:'GET',authorization:'Bearer fixture-key',servername:'provider.test',url:'/v1/models'});
    assert.deepEqual(await openProviderModels(`https://provider.test:${port}/v1/models`,{},deps),{models:['fixture'],hasMore:true,nextAfter:'fixture'});assert.equal(seen.authorization,undefined);
    await openProviderModels(`https://provider.test:${port}/v1/models`,{credential:'fixture-key',after:'model?/&next=evil'},deps);
    assert.equal(seen.url,'/v1/models?after=model%3F%2F%26next%3Devil');assert.equal(seen.authorization,'Bearer fixture-key');
    await assert.rejects(openProviderModels(`https://provider.test:${port}/v1/models`,{after:'bad\nvalue'},deps),/cursor/);
    await assert.rejects(openProviderModels(`https://provider.test:${port}/v1/models`,{after:'bad\ud800'},deps),/cursor/);
    for(const mode of ['api-key','x-api-key']){
      await openProviderModels(`https://provider.test:${port}/v1/models`,{credential:'fixture-key',authMode:mode},deps);
      assert.equal(seen.authorization,undefined);assert.deepEqual(credentialHeaders,{api:mode==='api-key'?'fixture-key':undefined,x:mode==='x-api-key'?'fixture-key':undefined});
    }
    await assert.rejects(openProviderModels(`https://provider.test:${port}/v1/models`,{credential:'fixture-key',authMode:'arbitrary-header'},deps),/authentication mode/);
    await assert.rejects(openProviderModels(`https://provider.test:${port}/redirect`,{credential:'fixture-key'},deps));assert.equal(redirects,0);
    await assert.rejects(openProviderModels(`https://provider.test:${port}/large`,{credential:'fixture-key'},deps),/limit/);
    await assert.rejects(openProviderModels(`https://other.test:${port}/v1/models`,{credential:'fixture-key'},deps),/certificate|hostname|altname/i);
    const prior=process.env.NODE_TLS_REJECT_UNAUTHORIZED;process.env.NODE_TLS_REJECT_UNAUTHORIZED='0';
    try{
      await assert.rejects(openProviderModels(`https://other.test:${port}/v1/models`,{credential:'fixture-key'},deps),/certificate|hostname|altname/i);
      await assert.rejects(openProviderStream(`https://other.test:${port}/v1/chat/completions`,{body:{},credential:'fixture-key'},deps),/certificate|hostname|altname/i);
    }finally{if(prior===undefined)delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;else process.env.NODE_TLS_REJECT_UNAUTHORIZED=prior;}
    await assert.rejects(openProviderModels('https://127.0.0.1/v1/models',{credential:'fixture-key'}));
  }finally{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}rmSync(dir,{recursive:true,force:true});}
});
