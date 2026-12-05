import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {PassThrough} from 'node:stream';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {encryptCredential} from '../server/secrets.mjs';
import {buildApp} from '../server/index.mjs';

test('disconnecting a streaming client cancels the provider request',async()=>{
  process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const db=openDatabase(':memory:');let upstream,resolveAbort;
  const aborted=new Promise(resolve=>{resolveAbort=resolve;});
  const app=buildApp(db,{providerStream:async(_endpoint,{signal})=>{
    upstream=new PassThrough();
    signal.addEventListener('abort',()=>{upstream.destroy();resolveAbort();},{once:true});
    setImmediate(()=>upstream.write('data: first\n\n'));
    return upstream;
  }});
  try {
    const user=await createUser(db,'testuser','test-password-long');
    const cookie=`watcher_session=${issueSession(db,user.id)}`;
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Provider','https://example.com/chat',encryptCredential('key','provider'));
    db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','example');
    await app.listen({host:'127.0.0.1',port:0});
    const body=JSON.stringify({model:'model',messages:[{role:'user',content:'hello'}]});
    await new Promise((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port:app.server.address().port,path:'/api/chat/completions',method:'POST',headers:{cookie,'content-type':'application/json','x-watcher-request':'1','content-length':Buffer.byteLength(body)}},response=>{
        assert.equal(response.statusCode,200);
        response.once('data',()=>{response.destroy();resolve();});
        response.on('error',()=>{});
      });
      req.on('error',reject);req.end(body);
    });
    await Promise.race([aborted,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Provider was not cancelled')),3000))]);
    assert.equal(upstream.destroyed,true);
  } finally {app.server.closeAllConnections();await app.close();delete process.env.WATCHER_SECRET_KEY;}
});
