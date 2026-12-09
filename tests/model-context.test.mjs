import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

async function setup(db){
  const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
  db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Fixture','https://example.com/v1/chat/completions','');
  db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
  const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'});return {admin,user,ah:headers(admin.id),uh:headers(user.id)};
}

test('model context bounds are admin-controlled, exposed to users and enforced before accounting',async()=>{
  let calls=0;const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>{calls++;return Readable.from(['data: [DONE]\n\n']);}});
  try{
    const {user,ah,uh}=await setup(db),url='/api/admin/providers/provider/models/model/context';
    assert.equal((await app.inject({method:'GET',url})).statusCode,401);assert.equal((await app.inject({method:'GET',url,headers:uh})).statusCode,403);
    const initial=(await app.inject({method:'GET',url,headers:ah})).json();assert.equal(initial.maxMessages,50);assert.equal(initial.maxJsonChars,100000);
    for(const payload of [{maxMessages:0,maxJsonChars:256,expectedEpoch:initial.epoch},{maxMessages:2,maxJsonChars:255,expectedEpoch:initial.epoch},{maxMessages:2,maxJsonChars:256,expectedEpoch:-1}])assert.equal((await app.inject({method:'PUT',url,headers:ah,payload})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url,headers:uh,payload:{maxMessages:1,maxJsonChars:256,expectedEpoch:initial.epoch}})).statusCode,403);
    const saved=await app.inject({method:'PUT',url,headers:ah,payload:{maxMessages:1,maxJsonChars:256,expectedEpoch:initial.epoch}});assert.equal(saved.statusCode,200);assert.ok(saved.json().epoch>initial.epoch);
    assert.equal((await app.inject({method:'PUT',url,headers:ah,payload:{maxMessages:50,maxJsonChars:100000,expectedEpoch:initial.epoch}})).statusCode,409);
    const model=(await app.inject({method:'GET',url:'/api/models',headers:uh})).json().models[0];assert.equal(model.maxMessages,1);assert.equal(model.maxJsonChars,256);
    const send=messages=>app.inject({method:'POST',url:'/api/chat/completions',headers:uh,payload:{model:'model',messages}});
    assert.equal((await send([{role:'user',content:'first'},{role:'user',content:'second'}])).statusCode,400);
    assert.equal((await send([{role:'user',content:'x'.repeat(300)}])).statusCode,400);assert.equal(calls,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM usage_daily WHERE user_id=?').get(user.id).n,0);
    assert.equal((await send([{role:'user',content:'allowed'}])).statusCode,200);assert.equal(calls,1);
    const unchanged=await app.inject({method:'PUT',url,headers:ah,payload:{maxMessages:1,maxJsonChars:256,expectedEpoch:saved.json().epoch}});assert.equal(unchanged.json().epoch,saved.json().epoch);
    const restored=await app.inject({method:'PUT',url,headers:ah,payload:{maxMessages:50,maxJsonChars:100000,expectedEpoch:unchanged.json().epoch}});assert.equal(restored.statusCode,200);assert.equal(db.prepare('SELECT count(*) AS n FROM model_context_limits').get().n,0);
  }finally{await app.close();}
});

test('changing and restoring context bounds invalidates an active inference request',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-model-context-')),path=join(dir,'db.sqlite');let started,release;
  const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const db=openDatabase(path),other=openDatabase(path),app=buildApp(db,{providerStream:async()=>{started();await gate;return Readable.from(['data: {"choices":[{"delta":{"content":"private stale output"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const {uh}=await setup(db);const pending=app.inject({method:'POST',url:'/api/chat/completions',headers:uh,payload:{model:'model',messages:[{role:'user',content:'fixture'}]}});await ready;
    other.exec("BEGIN IMMEDIATE; INSERT INTO model_context_limits VALUES('model',1,256); DELETE FROM model_context_limits WHERE model_id='model'; COMMIT;");
    release();const response=await pending;assert.notEqual(response.statusCode,200);assert.doesNotMatch(response.body,/private stale output/);
  }finally{release?.();await app.close();other.close();rmSync(dir,{recursive:true,force:true});}
});

test('local UTF-8 request limit rejects oversized multilingual input before accounting',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db,{localInferenceSocket:'/private/unused-fixture.sock'});
  try{
    const user=await createUser(db,'user','user-password-long'),headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('local','Local','local-socket','');db.prepare('INSERT INTO local_providers VALUES(?)').run('local');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','local','fixture-模型');
    const listed=(await app.inject({method:'GET',url:'/api/models',headers})).json().models[0];assert.ok(listed.maxJsonBytes>130000&&listed.maxJsonBytes<131072);
    const messages=Array.from({length:3},()=>({role:'user',content:'界'.repeat(16000)}));assert.ok(JSON.stringify(messages).length<100000);
    const response=await app.inject({method:'POST',url:'/api/chat/completions',headers,payload:{model:'model',messages}});
    assert.equal(response.statusCode,400);assert.match(response.json().error,/byte limit/);assert.equal(db.prepare('SELECT count(*) AS n FROM usage_daily WHERE user_id=?').get(user.id).n,0);
  }finally{await app.close();}
});

test('recording a model replacement revokes stale work and previous check evidence',async()=>{
  let started,release;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>{started();await gate;return Readable.from(['data: {"choices":[{"delta":{"content":"stale response"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const {ah,uh}=await setup(db),base='/api/admin/providers/provider/models/model',initial=(await app.inject({method:'GET',url:`${base}/context`,headers:ah})).json().epoch;
    db.prepare('INSERT INTO model_checks VALUES(?,?,?)').run('model','old-evidence',Date.now());
    const record=(payload,headers=ah,url=`${base}/replacement`)=>app.inject({method:'POST',url,headers,payload});
    assert.equal((await record({confirm:true,expectedEpoch:initial},uh)).statusCode,403);
    assert.equal((await record({confirm:false,expectedEpoch:initial})).statusCode,400);
    assert.equal((await record({confirm:true,expectedEpoch:initial},ah,'/api/admin/providers/other/models/model/replacement')).statusCode,404);
    const pending=app.inject({method:'POST',url:'/api/chat/completions',headers:uh,payload:{model:'model',messages:[{role:'user',content:'fixture'}]}});await ready;
    const saved=await record({confirm:true,expectedEpoch:initial});assert.equal(saved.statusCode,200);assert.ok(saved.json().epoch>initial);
    assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks WHERE model_id=?').get('model').n,0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='model.replacement:model'").get().n,1);
    assert.equal((await record({confirm:true,expectedEpoch:initial})).statusCode,409);
    release();const result=await pending;assert.notEqual(result.statusCode,200);assert.doesNotMatch(result.body,/stale response/);
  }finally{release?.();await app.close();}
});

test('declared model revisions are admin-managed, bounded and invalidate previous evidence',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const {ah,uh}=await setup(db),url='/api/admin/providers/provider/models/model/replacement';
    const read=async(headers=ah)=>app.inject({method:'GET',url,headers});
    const first=(await read()).json();assert.equal(first.revision,null);assert.equal((await read(uh)).statusCode,403);
    const write=payload=>app.inject({method:'POST',url,headers:ah,payload});
    for(const revision of ['', 'bad value','bad\u202ename','x'.repeat(129),42])assert.equal((await write({confirm:true,expectedEpoch:first.epoch,revision})).statusCode,400);
    db.prepare('INSERT INTO model_checks VALUES(?,?,?)').run('model','old-evidence',Date.now());
    const saved=await write({confirm:true,expectedEpoch:first.epoch,revision:'sha256:abc-123'});assert.equal(saved.statusCode,200);assert.ok(saved.json().epoch>first.epoch);
    assert.equal((await read()).json().revision,'sha256:abc-123');assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);
    assert.equal((await write({confirm:true,expectedEpoch:first.epoch,revision:'stale'})).statusCode,409);assert.equal((await read()).json().revision,'sha256:abc-123');
    db.prepare('INSERT INTO model_checks VALUES(?,?,?)').run('model','old-evidence',Date.now());const prior=saved.json().epoch;
    db.prepare('UPDATE model_revisions SET revision=? WHERE model_id=?').run('operator-v3','model');
    const after=(await read()).json();assert.ok(after.epoch>prior);assert.equal(after.revision,'operator-v3');assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);
    assert.equal((await write({confirm:true,expectedEpoch:after.epoch,revision:null})).statusCode,200);assert.equal((await read()).json().revision,null);
  }finally{await app.close();}
});
