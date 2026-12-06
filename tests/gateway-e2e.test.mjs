import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {encryptCredential} from '../server/secrets.mjs';
import {openProviderStream} from '../server/outbound.mjs';
import {buildApp} from '../server/index.mjs';

test('authenticated chat traverses the real HTTPS provider transport',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-gateway-'));
  process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const db=openDatabase(':memory:');let provider,app,received;
  try {
    const key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=provider.test','-addext','subjectAltName=DNS:provider.test'],{stdio:'ignore'});
    const ca=readFileSync(cert);
    provider=createServer({key:readFileSync(key),cert:ca},async(req,res)=>{
      let data='';for await(const chunk of req)data+=chunk;
      received={authorization:req.headers.authorization,path:req.url,body:JSON.parse(data),servername:req.socket.servername};
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n');
      setImmediate(()=>res.end('data: [DONE]\n\n'));
    });
    provider.listen(0,'127.0.0.1');await once(provider,'listening');
    // Test-only resolution routes the TLS-verified fixture hostname to loopback.
    const dependencies={ca,resolveEndpoint:async endpoint=>({url:new URL(endpoint),address:'127.0.0.1'})};
    app=buildApp(db,{providerStream:(endpoint,options)=>openProviderStream(endpoint,options,dependencies)});
    const user=await createUser(db,'testuser','test-password-long');
    const cookie=`watcher_session=${issueSession(db,user.id)}`;
    const endpoint=`https://provider.test:${provider.address().port}/v1/chat/completions`;
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Test',endpoint,encryptCredential('provider-secret','provider'));
    db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','model-name');
    await app.listen({host:'127.0.0.1',port:0});
    const response=await fetch(`http://127.0.0.1:${app.server.address().port}/api/chat/completions`,{method:'POST',headers:{cookie,'content-type':'application/json','x-watcher-request':'1'},body:JSON.stringify({model:'model',messages:[{role:'user',content:'Hello'}]})});
    assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/^text\/event-stream/);
    const text=await response.text();assert.match(text,/"content":"Hello"/);assert.match(text,/\[DONE\]/);
    assert.equal(received.authorization,'Bearer provider-secret');assert.equal(received.path,'/v1/chat/completions');assert.equal(received.servername,'provider.test');
    assert.deepEqual(received.body,{model:'model-name',messages:[{role:'user',content:'Hello'}],stream:true,max_tokens:2048});
    assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(user.id).requests,1);
  } finally {
    if(app){app.server.closeAllConnections();await app.close();}else db.close();
    if(provider)await new Promise(resolve=>provider.close(resolve));
    delete process.env.WATCHER_SECRET_KEY;rmSync(dir,{recursive:true,force:true});
  }
});
