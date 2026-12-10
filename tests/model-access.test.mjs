import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

test('model policies preserve open defaults and enforce per-account chat access across instances',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-model-access-')),path=join(dir,'db.sqlite');let hold=false,started,release,gate;
  const db=openDatabase(path),otherDb=openDatabase(path),app=buildApp(db,{providerStream:async()=>{if(hold){started();await gate;}return Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),other=await createUser(db,'other','other-password-long');
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Fixture','https://example.com/v1/chat/completions','');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),ah=headers(admin.id),uh=headers(user.id),oh=headers(other.id),url='/api/admin/providers/provider/models/model/access';
    const chat=h=>app.inject({method:'POST',url:'/api/chat/completions',headers:h,payload:{model:'model',messages:[{role:'user',content:'synthetic'}]}});
    const epoch=()=>db.prepare('SELECT epoch FROM model_security_epochs WHERE model_id=?').get('model').epoch;
    const save=(payload,headers=ah,expectedEpoch=epoch())=>app.inject({method:'PUT',url,headers,payload:{...payload,expectedEpoch}});
    assert.deepEqual((await app.inject({method:'GET',url,headers:ah})).json(),{restricted:false,userIds:[],epoch:epoch()});
    assert.equal((await app.inject({method:'GET',url:'/api/models',headers:oh})).json().models.length,1);
    assert.equal((await save({restricted:true,userIds:[user.id]},uh)).statusCode,403);
    for(const payload of [{restricted:true,userIds:[user.id,user.id]},{restricted:false,userIds:[user.id]},{restricted:true,userIds:['missing']}])assert.equal((await save(payload)).statusCode,400);
    assert.equal((await save({restricted:true,userIds:[user.id]})).statusCode,200);
    db.prepare('INSERT INTO model_revisions VALUES(?,?)').run('model','release-v2');
    assert.equal((await app.inject({method:'GET',url:'/api/models',headers:uh})).json().models[0].declaredRevision,'release-v2');
    assert.deepEqual((await app.inject({method:'GET',url:'/api/models',headers:oh})).json().models,[]);
    assert.equal((await save({restricted:true,userIds:[other.id,'missing']})).statusCode,400);assert.deepEqual((await app.inject({method:'GET',url,headers:ah})).json(),{restricted:true,userIds:[user.id],epoch:epoch()});
    const stale=epoch();otherDb.prepare('INSERT INTO model_access_grants VALUES(?,?)').run('model',other.id);
    assert.equal((await save({restricted:true,userIds:[user.id]},ah,stale)).statusCode,409);assert.equal(db.prepare('SELECT count(*) AS n FROM model_access_grants WHERE model_id=?').get('model').n,2);
    otherDb.prepare('DELETE FROM model_access_grants WHERE model_id=? AND user_id=?').run('model',other.id);
    assert.equal((await app.inject({method:'GET',url:'/api/models',headers:uh})).json().models.length,1);
    assert.deepEqual((await app.inject({method:'GET',url:'/api/models',headers:oh})).json().models,[]);
    assert.equal((await chat(oh)).statusCode,404);assert.equal((await chat(uh)).statusCode,200);
    const unchanged=epoch();
    await save({restricted:true,userIds:[user.id]});assert.equal(epoch(),unchanged);
    hold=true;const ready=new Promise(resolve=>{started=resolve;});gate=new Promise(resolve=>{release=resolve;});const pending=chat(uh);await ready;
    otherDb.prepare('DELETE FROM model_access_grants WHERE model_id=? AND user_id=?').run('model',user.id);otherDb.prepare('INSERT INTO model_access_grants VALUES(?,?)').run('model',user.id);release();
    const result=await pending;assert.notEqual(result.statusCode,200);assert.doesNotMatch(result.body,/fixture/);hold=false;
    await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:ah,payload:{suspended:true}});
    assert.equal(db.prepare('SELECT count(*) AS n FROM model_access_grants WHERE user_id=?').get(user.id).n,0);
    assert.equal((await save({restricted:true,userIds:[user.id]})).statusCode,400);
    await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:ah,payload:{suspended:false}});
    assert.deepEqual((await app.inject({method:'GET',url:'/api/models',headers:headers(user.id)})).json().models,[]);
    assert.equal((await save({restricted:false,userIds:[]})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:'/api/models',headers:oh})).json().models.length,1);
  }finally{release?.();await app.close();otherDb.close();rmSync(dir,{recursive:true,force:true});}
});

test('restricted model access applies to local embeddings and cancels stale work',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-model-embedding-access-')),path=join(dir,'db.sqlite'),socket=join(dir,'engine.sock');let hold=false,started,release,gate;
  const engine=createServer(async(req,res)=>{if(hold){started();await gate;}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{index:0,embedding:[0.2,0.8]}]}));});
  engine.listen(socket);await once(engine,'listening');const db=openDatabase(path),otherDb=openDatabase(path),app=buildApp(db,{localInferenceSocket:socket,enableLocalEmbeddings:true});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),other=await createUser(db,'other','other-password-long');
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('local','Local','local-socket','');db.prepare('INSERT INTO local_providers VALUES(?)').run('local');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','local','fixture');db.prepare("INSERT INTO model_capabilities VALUES('model','embeddings')").run();
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),ah=headers(admin.id),uh=headers(user.id),oh=headers(other.id),policy='/api/admin/providers/local/models/model/access';
    const expectedEpoch=db.prepare('SELECT epoch FROM model_security_epochs WHERE model_id=?').get('model').epoch;
    assert.equal((await app.inject({method:'PUT',url:policy,headers:ah,payload:{restricted:true,userIds:[user.id],expectedEpoch}})).statusCode,200);
    assert.deepEqual((await app.inject({method:'GET',url:'/api/memory/embedding-models',headers:oh})).json().models,[]);
    db.prepare('INSERT INTO model_revisions VALUES(?,?)').run('model','embed-v2');
    const listed=(await app.inject({method:'GET',url:'/api/memory/embedding-models',headers:uh})).json().models;assert.equal(listed.length,1);assert.equal(listed[0].declaredRevision,'embed-v2');
    const payload={model:'model',text:'synthetic',confirm:true,expectedEpoch:listed[0].epoch};
    assert.equal((await app.inject({method:'POST',url:'/api/memory/embeddings',headers:oh,payload})).statusCode,404);
    assert.equal((await app.inject({method:'POST',url:'/api/memory/embeddings',headers:uh,payload})).statusCode,200);
    hold=true;const ready=new Promise(resolve=>{started=resolve;});gate=new Promise(resolve=>{release=resolve;});
    const pending=app.inject({method:'POST',url:'/api/memory/embeddings',headers:uh,payload});await ready;
    otherDb.prepare('DELETE FROM model_access_grants WHERE model_id=? AND user_id=?').run('model',user.id);otherDb.prepare('INSERT INTO model_access_grants VALUES(?,?)').run('model',user.id);release();
    assert.notEqual((await pending).statusCode,200);hold=false;
    assert.equal((await app.inject({method:'POST',url:'/api/memory/embeddings',headers:uh,payload})).statusCode,409);
    const fresh=(await app.inject({method:'GET',url:'/api/memory/embedding-models',headers:uh})).json().models[0].epoch;
    const replacement=await app.inject({method:'POST',url:'/api/admin/providers/local/models/model/replacement',headers:ah,payload:{confirm:true,expectedEpoch:fresh}});assert.equal(replacement.statusCode,200);
    assert.equal((await app.inject({method:'POST',url:'/api/memory/embeddings',headers:uh,payload:{...payload,expectedEpoch:fresh}})).statusCode,409);
  }finally{release?.();await app.close();otherDb.close();engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});
