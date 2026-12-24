import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable,PassThrough} from 'node:stream';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {CLOUD_CHAT_CAPACITY,acquireCloudChatLease,releaseCloudChatLease} from '../server/cloud-chat-leases.mjs';
import {acquireLocalLease,releaseLocalLease} from '../server/local-inference-leases.mjs';
import {acquireProviderAdminLease,releaseProviderAdminLease} from '../server/provider-admin-leases.mjs';

test('cloud chat capacity is shared across database connections and expires independently',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-cloud-chat-')),path=join(dir,'db.sqlite'),one=openDatabase(path),two=openDatabase(path);
  try{
    const ids=Array.from({length:CLOUD_CHAT_CAPACITY},(_,i)=>acquireCloudChatLease(i%2?one:two,1000));assert.ok(ids.every(Boolean));assert.equal(acquireCloudChatLease(two,1000),null);
    const local=acquireLocalLease(one,1000),admin=acquireProviderAdminLease(two,1000);assert.ok(local&&admin);
    releaseCloudChatLease(one,ids[0]);assert.ok(acquireCloudChatLease(two,1000));assert.equal(acquireCloudChatLease(one,1000),null);
    assert.ok(acquireCloudChatLease(one,151001));assert.equal(two.prepare('SELECT count(*) AS n FROM cloud_chat_leases').get().n,1);
    releaseLocalLease(one,local);releaseProviderAdminLease(two,admin);
  }finally{one.close();two.close();rmSync(dir,{recursive:true,force:true});}
});

test('cloud chat capacity rejects before dispatch, accounts attempts and releases on completion or failure',async()=>{
  let calls=0,fail=false;const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>{calls++;if(fail)throw new Error('upstream fixture');return Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const user=await createUser(db,'user','user-password-long'),headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Cloud','https://example.com/v1/chat/completions','');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    const ids=Array.from({length:CLOUD_CHAT_CAPACITY},()=>acquireCloudChatLease(db)),request={method:'POST',url:'/api/chat/completions',headers,payload:{model:'model',messages:[{role:'user',content:'hello'}]}};
    const rejected=await app.inject(request);assert.equal(rejected.statusCode,429);assert.match(rejected.json().error,/counted toward your daily limit/);assert.equal(calls,0);assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(user.id).requests,1);
    releaseCloudChatLease(db,ids.pop());const completed=await app.inject(request);assert.equal(completed.statusCode,200);assert.match(completed.body,/fixture/);assert.equal(calls,1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM cloud_chat_leases').get().n,CLOUD_CHAT_CAPACITY-1);
    fail=true;const failed=await app.inject(request);assert.equal(failed.statusCode,502);assert.equal(calls,2);assert.equal(db.prepare('SELECT count(*) AS n FROM cloud_chat_leases').get().n,CLOUD_CHAT_CAPACITY-1);
    assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(user.id).requests,3);for(const id of ids)releaseCloudChatLease(db,id);
  }finally{await app.close();}
});


test('concurrent cloud streams hold separate slots until they finish',async()=>{
  const streams=[];let dispatched;const ready=new Promise(resolve=>{dispatched=resolve;});
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>{const stream=new PassThrough();streams.push(stream);if(streams.length===CLOUD_CHAT_CAPACITY)dispatched();return stream;}});
  try{
    const user=await createUser(db,'user','user-password-long'),headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Cloud','https://example.com/v1/chat/completions','');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    const request={method:'POST',url:'/api/chat/completions',headers,payload:{model:'model',messages:[{role:'user',content:'hello'}]}};
    const pending=Array.from({length:CLOUD_CHAT_CAPACITY},()=>app.inject(request));await ready;assert.equal(db.prepare('SELECT count(*) AS n FROM cloud_chat_leases').get().n,CLOUD_CHAT_CAPACITY);
    assert.equal((await app.inject(request)).statusCode,429);assert.equal(streams.length,CLOUD_CHAT_CAPACITY);
    for(const stream of streams)stream.end('data: [DONE]\n\n');const responses=await Promise.all(pending);assert.ok(responses.every(response=>response.statusCode===200));assert.equal(db.prepare('SELECT count(*) AS n FROM cloud_chat_leases').get().n,0);
  }finally{for(const stream of streams)stream.destroy();await app.close();}
});


test('client disconnect cancels cloud stream and releases its capacity',async()=>{
  let calls=0,aborted=false,stream;const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async(_endpoint,{signal})=>{
    calls++;if(calls>1)return Readable.from(['data: [DONE]\n\n']);
    stream=new PassThrough();signal.addEventListener('abort',()=>{aborted=true;stream.destroy();},{once:true});stream.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');return stream;
  }});
  try{
    const user=await createUser(db,'user','user-password-long'),token=issueSession(db,user.id);db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Cloud','https://example.com/v1/chat/completions','');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    const address=await app.listen({host:'127.0.0.1',port:0}),controller=new AbortController(),response=await fetch(`${address}/api/chat/completions`,{method:'POST',headers:{cookie:`watcher_session=${token}`,'content-type':'application/json','x-watcher-request':'1'},body:JSON.stringify({model:'model',messages:[{role:'user',content:'hello'}]}),signal:controller.signal});
    assert.equal(response.status,200);assert.match(new TextDecoder().decode((await response.body.getReader().read()).value),/partial/);assert.equal(db.prepare('SELECT count(*) AS n FROM cloud_chat_leases').get().n,1);controller.abort();
    const deadline=Date.now()+3000;while((!aborted||db.prepare('SELECT count(*) AS n FROM cloud_chat_leases').get().n)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(aborted,true);assert.equal(db.prepare('SELECT count(*) AS n FROM cloud_chat_leases').get().n,0);
    const next=await app.inject({method:'POST',url:'/api/chat/completions',headers:{cookie:`watcher_session=${token}`,'x-watcher-request':'1'},payload:{model:'model',messages:[{role:'user',content:'again'}]}});assert.equal(next.statusCode,200);assert.equal(calls,2);assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(user.id).requests,2);
  }finally{stream?.destroy();await app.close();}
});
