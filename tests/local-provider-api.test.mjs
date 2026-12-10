import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession,revokeSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {acquireLocalLease,releaseLocalLease} from '../server/local-inference-leases.mjs';
import {acquireProviderAdminLease,releaseProviderAdminLease} from '../server/provider-admin-leases.mjs';

test('administrator registers an operator-bound local provider without credentials',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-local-api-')),socket=join(dir,'engine.sock');let seen,chatCalls=0;
  const engine=createServer(async(req,res)=>{if(req.method==='GET'&&req.url==='/v1/models'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'fixture'},{id:'other'}]}));return;}chatCalls++;let body='';for await(const chunk of req)body+=chunk;seen={url:req.url,authorization:req.headers.authorization,body:JSON.parse(body)};res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: {"choices":[{"delta":{"content":"local"}}]}\n\ndata: [DONE]\n\n');});
  engine.listen(socket);await once(engine,'listening');const db=openDatabase(':memory:'),app=buildApp(db,{localInferenceSocket:socket});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),ah=headers(admin.id),uh=headers(user.id);
    assert.equal((await app.inject({method:'POST',url:'/api/admin/providers',headers:uh,payload:{type:'local-socket',name:'Local'}})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:'/api/admin/providers',headers:ah,payload:{type:'local-socket',name:'Local',endpoint:'http://127.0.0.1'}})).statusCode,400);
    assert.equal((await app.inject({method:'POST',url:'/api/admin/providers',headers:ah,payload:{type:'local-socket',name:'Bad\u202ename'}})).statusCode,400);
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers:ah,payload:{type:'local-socket',name:'Local'}});assert.equal(created.statusCode,201);
    const id=created.json().provider.id;
    assert.equal((await app.inject({method:'POST',url:`/api/admin/providers/${id}/discover`,headers:uh})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:`/api/admin/providers/${id}/discover`,headers:ah})).statusCode,503);
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/credential`,headers:ah,payload:{credential:'secret'}})).statusCode,409);
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/authentication`,headers:ah,payload:{mode:'api-key'}})).statusCode,409);
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/discovery-path`,headers:ah,payload:{path:'/other/models'}})).statusCode,409);
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/details`,headers:ah,payload:{name:'Changed',endpoint:'https://example.com'}})).statusCode,409);
    const registered=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models`,headers:ah,payload:{model:'fixture'}});const model=registered.json().model.id;
    const chat={method:'POST',url:'/api/chat/completions',headers:uh,payload:{model,messages:[{role:'user',content:'hello'}]}};
    assert.equal((await app.inject(chat)).statusCode,404);
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers:ah,payload:{enabled:true}});
    const cloudA=acquireProviderAdminLease(db),cloudB=acquireProviderAdminLease(db);assert.ok(cloudA&&cloudB);
    const discovery=await app.inject({method:'POST',url:`/api/admin/providers/${id}/discover`,headers:ah});assert.equal(discovery.statusCode,200);assert.deepEqual(discovery.json().models,['fixture','other']);
    releaseProviderAdminLease(db,cloudA);releaseProviderAdminLease(db,cloudB);
    assert.equal((await app.inject({method:'POST',url:`/api/admin/providers/${id}/discover`,headers:ah,payload:{after:'fixture',expectedEpoch:discovery.json().configEpoch}})).statusCode,400);
    const result=await app.inject(chat);assert.equal(result.statusCode,200);assert.match(result.body,/local/);
    assert.equal(seen.url,'/v1/chat/completions');assert.equal(seen.authorization,undefined);assert.equal(seen.body.model,'fixture');
    assert.equal(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,0);
    assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(user.id).requests,1);
    const one=acquireLocalLease(db),two=acquireLocalLease(db);assert.ok(one&&two);const limited=await app.inject(chat);assert.equal(limited.statusCode,429);assert.match(limited.json().error,/counted toward your daily limit/);assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(user.id).requests,2);assert.equal(chatCalls,1);releaseLocalLease(db,one);releaseLocalLease(db,two);
  }finally{await app.close();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('embedding API requires explicit opt-in, a declared local model, quota and active session',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-embedding-api-')),socket=join(dir,'engine.sock');let seen,onStarted,release,delayed=false,calls=0;
  const started=new Promise(resolve=>{onStarted=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const engine=createServer(async(req,res)=>{calls++;let body='';for await(const chunk of req)body+=chunk;seen={url:req.url,authorization:req.headers.authorization,body:JSON.parse(body)};if(delayed){onStarted();await gate;}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{index:0,embedding:[0.2,0.8]}]}));});
  engine.listen(socket);await once(engine,'listening');const db=openDatabase(':memory:'),app=buildApp(db,{localInferenceSocket:socket,enableLocalEmbeddings:true});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('local','Local','local-socket','');db.prepare('INSERT INTO local_providers VALUES(?)').run('local');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','local','fixture');
    const token=issueSession(db,user.id),headers={cookie:`watcher_session=${token}`,'x-watcher-request':'1'},payload={model:'model',text:'synthetic note',confirm:true},call=(h=headers,p=payload)=>app.inject({method:'POST',url:'/api/memory/embeddings',headers:h,payload:p});
    assert.equal((await call({})).statusCode,401);assert.equal((await call({cookie:headers.cookie})).statusCode,403);
    assert.equal((await call(headers,{...payload,confirm:false})).statusCode,400);
    assert.equal((await call()).statusCode,404);
    assert.deepEqual((await app.inject({method:'GET',url:'/api/memory/embedding-models',headers})).json().models,[]);
    db.prepare("INSERT INTO model_capabilities VALUES(?, 'embeddings')").run('model');
    const models=(await app.inject({method:'GET',url:'/api/memory/embedding-models',headers})).json().models;
    assert.equal(models.length,1);const epoch=models[0].epoch;assert.ok(Number.isSafeInteger(epoch));assert.deepEqual(models[0],{id:'model',model_id:'fixture',provider:'Local',declaredRevision:null,epoch});
    const response=await call(headers,{...payload,expectedEpoch:epoch});assert.equal(response.statusCode,200);assert.deepEqual(response.json(),{embedding:[0.2,0.8],epoch});assert.equal(response.headers['cache-control'],'no-store');
    assert.equal(seen.url,'/v1/embeddings');assert.equal(seen.authorization,undefined);assert.deepEqual(seen.body,{model:'fixture',input:'synthetic note'});
    assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(user.id).requests,1);
    db.exec("UPDATE providers SET enabled=0 WHERE id='local'; UPDATE providers SET enabled=1 WHERE id='local';");
    assert.equal((await call(headers,{...payload,expectedEpoch:epoch})).statusCode,409);assert.equal(calls,1);
    assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(user.id).requests,1);
    const one=acquireLocalLease(db),two=acquireLocalLease(db);const limited=await call();assert.equal(limited.statusCode,429);assert.match(limited.json().error,/counted toward your daily limit/);assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(user.id).requests,2);assert.equal(calls,1);releaseLocalLease(db,one);releaseLocalLease(db,two);
    delayed=true;const pending=call();await started;revokeSession(db,token);release();assert.notEqual((await pending).statusCode,200);
    assert.equal(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,0);
    assert.ok(admin);
  }finally{release();await app.close();engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('local provider registration requires operator configuration',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db,{localInferenceSocket:''});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin');const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    assert.equal((await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{type:'local-socket',name:'Local'}})).statusCode,503);
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('local','Local','local-socket','');db.prepare('INSERT INTO local_providers VALUES(?)').run('local');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','local','fixture');
    assert.deepEqual((await app.inject({method:'GET',url:'/api/models',headers})).json().models,[]);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload:{model:'model',messages:[{role:'user',content:'hello'}]}})).statusCode,503);
    assert.equal((await app.inject({method:'POST',url:'/api/memory/embeddings',headers,payload:{model:'model',text:'test',confirm:true}})).statusCode,503);
    assert.deepEqual((await app.inject({method:'GET',url:'/api/memory/embedding-models',headers})).json().models,[]);
  }
  finally{await app.close();}
});

test('restored embedding authorization cannot release an in-flight result',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-embedding-epoch-')),socket=join(dir,'engine.sock'),path=join(dir,'db.sqlite');let onStarted,release,gate;
  const engine=createServer(async(req,res)=>{for await(const _chunk of req){}onStarted();await gate;res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{index:0,embedding:[0.2,0.8]}]}));});
  engine.listen(socket);await once(engine,'listening');const db=openDatabase(path),other=openDatabase(path),app=buildApp(db,{localInferenceSocket:socket,enableLocalEmbeddings:true});
  try{
    const user=await createUser(db,'user','user-password-long');
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('local','Local','local-socket','');db.prepare('INSERT INTO local_providers VALUES(?)').run('local');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','local','fixture');db.prepare("INSERT INTO model_capabilities VALUES(?, 'embeddings')").run('model');
    const headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    for(const mutation of [
      ()=>{other.exec("DELETE FROM model_capabilities WHERE model_id='model' AND capability='embeddings'; INSERT INTO model_capabilities VALUES('model','embeddings');");},
      ()=>{other.exec("UPDATE models SET enabled=0 WHERE id='model'; UPDATE models SET enabled=1 WHERE id='model';");},
      ()=>{other.exec("UPDATE providers SET enabled=0 WHERE id='local'; UPDATE providers SET enabled=1 WHERE id='local';");}
    ]){
      const started=new Promise(resolve=>{onStarted=resolve;});gate=new Promise(resolve=>{release=resolve;});
      const pending=app.inject({method:'POST',url:'/api/memory/embeddings',headers,payload:{model:'model',text:'synthetic',confirm:true}});await started;mutation();release();
      assert.notEqual((await pending).statusCode,200);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,0);
  }finally{release?.();await app.close();other.close();engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});

test('a broken local engine stream releases its lease for the next request',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-local-broken-')),socket=join(dir,'engine.sock');let calls=0;
  const engine=createServer(async(req,res)=>{for await(const _chunk of req){}calls++;res.writeHead(200,{'content-type':'text/event-stream'});if(calls===1){res.write('data: partial\n\n');setTimeout(()=>res.destroy(),25);}else res.end('data: [DONE]\n\n');});
  engine.listen(socket);await once(engine,'listening');const db=openDatabase(':memory:'),app=buildApp(db,{localInferenceSocket:socket});
  try{
    const user=await createUser(db,'local-broken-user','local-broken-password');
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('local','Local','local-socket','');db.prepare('INSERT INTO local_providers VALUES(?)').run('local');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','local','fixture');
    const headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'},payload={model:'model',messages:[{role:'user',content:'hello'}]};
    let timeout;const finished=app.inject({method:'POST',url:'/api/chat/completions',headers,payload}).then(()=>true,()=>true);
    try{assert.equal(await Promise.race([finished,new Promise(resolve=>{timeout=setTimeout(()=>resolve(false),2000);})]),true);}finally{clearTimeout(timeout);}
    const deadline=Date.now()+2000;while(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,0);
    const next=await app.inject({method:'POST',url:'/api/chat/completions',headers,payload});assert.equal(next.statusCode,200);assert.match(next.body,/\[DONE\]/);assert.equal(calls,2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,0);
  }finally{await app.close();engine.closeAllConnections();await new Promise(resolve=>engine.close(resolve));rmSync(dir,{recursive:true,force:true});}
});
