import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {checkSyntheticStream} from '../server/provider-check.mjs';

test('synthetic stream check requires complete nonempty bounded output',async()=>{
  await checkSyntheticStream(Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\r','\n\r\ndata: [DONE]\r\r']));
  await assert.rejects(checkSyntheticStream(Readable.from(['data: [DONE]\n\n'])),/nonempty|text stream/);
  await assert.rejects(checkSyntheticStream(Readable.from(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'])),/text stream/);
  await assert.rejects(checkSyntheticStream(Readable.from(['data: '+ 'x'.repeat(262145)])),/limit/);
});

test('a model check cannot record evidence after the provider is disabled',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  let start,release;const started=new Promise(resolve=>{start=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>{start();await gate;return Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{name:'Cloud',endpoint:'https://example.com/v1/chat/completions',credential:'fixture'}});const id=created.json().provider.id;
    const registered=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models`,headers,payload:{model:'fixture'}});const model=registered.json().model.id;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:true}});
    const pending=app.inject({method:'POST',url:`/api/admin/providers/${id}/models/${model}/check`,headers,payload:{confirm:true}});await started;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:false}});release();
    assert.equal((await pending).statusCode,403);assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);
  }finally{release();await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});

test('a model check cannot record evidence after a fast disable and restore',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');let onStarted,release,gate;
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>{onStarted();await gate;return Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{name:'Cloud',endpoint:'https://example.com/v1/chat/completions',credential:'fixture'}}),id=created.json().provider.id;
    const registered=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models`,headers,payload:{model:'fixture'}}),model=registered.json().model.id;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:true}});
    for(const url of [`/api/admin/providers/${id}`,`/api/admin/providers/${id}/models/${model}`]){
      const started=new Promise(resolve=>{onStarted=resolve;});gate=new Promise(resolve=>{release=resolve;});
      const pending=app.inject({method:'POST',url:`/api/admin/providers/${id}/models/${model}/check`,headers,payload:{confirm:true}});await started;
      await app.inject({method:'PATCH',url,headers,payload:{enabled:false}});await app.inject({method:'PATCH',url,headers,payload:{enabled:true}});release();
      assert.notEqual((await pending).statusCode,200);assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);
    }
  }finally{release?.();await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});

test('administrator confirms a bounded model check and records only matching evidence',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');let seen;
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async(endpoint,options)=>{seen={endpoint,...options};return Readable.from(['data: {"choices":[{"delta":{"content":"private fixture response"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),ah=headers(admin.id),uh=headers(user.id);
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers:ah,payload:{name:'Cloud',endpoint:'https://example.com/v1/chat/completions',credential:'private-key'}});const id=created.json().provider.id;
    const registered=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models`,headers:ah,payload:{model:'fixture'}});const model=registered.json().model.id,url=`/api/admin/providers/${id}/models/${model}/check`;
    assert.equal((await app.inject({method:'POST',url,headers:uh,payload:{confirm:true}})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url,headers:ah,payload:{}})).statusCode,400);
    assert.equal((await app.inject({method:'POST',url,headers:ah,payload:{confirm:true}})).statusCode,503);
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers:ah,payload:{enabled:true}});
    const checked=await app.inject({method:'POST',url,headers:ah,payload:{confirm:true}});assert.equal(checked.statusCode,200);assert.ok(!checked.body.includes('private fixture response'));assert.ok(!checked.body.includes('private-key'));
    assert.equal(seen.body.max_tokens,16);assert.deepEqual(seen.body.messages,[{role:'user',content:'Reply with the word READY.'}]);
    assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(admin.id).requests,1);
    let models=(await app.inject({method:'GET',url:`/api/admin/providers/${id}/models`,headers:ah})).json().models;
    assert.deepEqual(models[0].capabilities.verified,['streaming_chat']);assert.ok(models[0].capabilities.checkedAt);
    await app.inject({method:'PUT',url:`/api/admin/providers/${id}/credential`,headers:ah,payload:{credential:'rotated'}});
    models=(await app.inject({method:'GET',url:`/api/admin/providers/${id}/models`,headers:ah})).json().models;assert.deepEqual(models[0].capabilities.verified,[]);
    await app.inject({method:'PUT',url:`/api/admin/providers/${id}/output-limit`,headers:ah,payload:{parameter:'none'}});
    assert.equal((await app.inject({method:'POST',url,headers:ah,payload:{confirm:true}})).statusCode,400);
  }finally{await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});
