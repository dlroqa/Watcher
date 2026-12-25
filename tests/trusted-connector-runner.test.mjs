import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {TrustedConnectorRunner} from '../server/trusted-connector-runner.mjs';
import {ConnectorRegistry} from '../packages/core/registry.mjs';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession,revokeSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {executeAuthorizedConnector} from '../server/connectors.mjs';

function grantPayload(db,userId,granted,id='fixture'){
  const expectedEpoch=db.prepare('SELECT COALESCE((SELECT epoch FROM connector_grant_epochs WHERE connector_id=? AND user_id=?),0) AS epoch').get(id,userId).epoch;
  return {granted,expectedEpoch};
}

const worker=fileURLToPath(new URL('../integration/fixtures/trusted-connector-worker.mjs',import.meta.url));
const runner=options=>new TrustedConnectorRunner({workers:new Map([['fixture',worker]]),...options});

test('trusted worker uses an allowlist, bounded JSON and a clean environment',async()=>{
  const previous=process.env.WATCHER_FIXTURE_SECRET;process.env.WATCHER_FIXTURE_SECRET='must-not-inherit';
  try{
    const r=runner({maxInputBytes:128,maxOutputBytes:128});
    assert.deepEqual(await r.execute('fixture',{value:42}),{value:42});
    assert.deepEqual(await r.execute('fixture',{mode:'environment'}),{secret:null});
    await assert.rejects(r.execute('unknown',{}),/unavailable/);
    await assert.rejects(r.execute('fixture',{value:'x'.repeat(200)}),/input limit/);
    const circular={};circular.self=circular;await assert.rejects(r.execute('fixture',circular),/JSON serializable/);
    await assert.rejects(r.execute('fixture',{mode:'large'}),/output limit/);
    await assert.rejects(r.execute('fixture',{mode:'malformed'}),/invalid JSON/);
    await assert.rejects(r.execute('fixture',{mode:'crash'}),/failed/);
  }finally{if(previous===undefined)delete process.env.WATCHER_FIXTURE_SECRET;else process.env.WATCHER_FIXTURE_SECRET=previous;}
});

test('deadline and cancellation terminate a worker and release its slot',async()=>{
  const r=runner({maxConcurrent:1,timeoutMs:1000});
  const pending=r.execute('fixture',{mode:'hang'});
  await assert.rejects(r.execute('fixture',{}),/concurrency/);
  await assert.rejects(pending,/timed out/);
  assert.deepEqual(await r.execute('fixture',{value:'after timeout'}),{value:'after timeout'});
  const controller=new AbortController(),cancelled=r.execute('fixture',{mode:'hang'},{signal:controller.signal});controller.abort();
  await assert.rejects(cancelled,/cancelled/);
  await assert.rejects(r.execute('fixture',{}, {signal:controller.signal}),/cancelled/);
  assert.deepEqual(await r.execute('fixture',{value:'after cancellation'}),{value:'after cancellation'});
});

test('cancellation during input serialization does not start a worker or reserve a slot',async()=>{
  const r=runner({maxConcurrent:1}),controller=new AbortController();
  const cancelled=r.execute('fixture',{toJSON(){controller.abort();return {mode:'hang'};}},{signal:controller.signal});
  const next=r.execute('fixture',{value:'slot available'});
  await assert.rejects(cancelled,/cancelled/);
  assert.deepEqual(await next,{value:'slot available'});
});

test('server authorization is checked before an allowlisted worker runs',async()=>{
  const db=openDatabase(':memory:'),r=runner(),registry=new ConnectorRegistry();
  registry.register({id:'fixture',version:1,environment:'server'},{execute:(input,context)=>r.execute('fixture',input,{signal:context.signal})});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),other=await createUser(db,'other','other-password-long');
    const userToken=issueSession(db,user.id),otherToken=issueSession(db,other.id);
    db.prepare('INSERT INTO connector_grants(connector_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run('fixture',user.id,admin.id,Date.now());
    assert.deepEqual(await executeAuthorizedConnector(db,registry,userToken,'fixture',{value:'allowed'}),{value:'allowed'});
    await assert.rejects(executeAuthorizedConnector(db,registry,otherToken,'fixture',{value:'denied'}),/denied/);
    db.prepare('UPDATE users SET suspended=1 WHERE id=?').run(user.id);
    await assert.rejects(executeAuthorizedConnector(db,registry,userToken,'fixture',{}),/denied/);
  }finally{db.close();}
});

test('timeout terminates descendants that remain in the worker process group',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-worker-group-')),ready=join(dir,'ready'),marker=join(dir,'marker');
  const r=runner({timeoutMs:1000});
  try{
    const pending=r.execute('fixture',{mode:'descendant',ready,marker});
    for(let i=0;i<40&&!existsSync(ready);i++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(existsSync(ready),true,'fixture did not create a descendant');
    await assert.rejects(pending,/timed out/);
    await new Promise(resolve=>setTimeout(resolve,1200));
    assert.equal(existsSync(marker),false,'descendant survived the timeout');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('normal worker exit terminates remaining descendants in its process group',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-worker-exit-')),marker=join(dir,'marker');
  try{
    const result=await runner({timeoutMs:4000}).execute('fixture',{mode:'exit-with-descendant',marker});
    assert.ok(Number.isInteger(result.pid));
    await new Promise(resolve=>setTimeout(resolve,2200));
    assert.equal(existsSync(marker),false,'descendant survived the worker exit');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('revocation cancels an active trusted worker and releases its slot', {timeout:10000}, async()=>{
  const db=openDatabase(':memory:'),r=runner({maxConcurrent:1,timeoutMs:5000}),registry=new ConnectorRegistry();let onStarted,onSettled;
  const started=new Promise(resolve=>{onStarted=resolve;}),settled=new Promise(resolve=>{onSettled=resolve;});
  registry.register({id:'fixture',version:1,environment:'server'},{execute:(input,context)=>{const task=r.execute('fixture',input,{signal:context.signal});task.then(onSettled,onSettled);onStarted();return task;}});
  const app=buildApp(db,{connectorRegistry:registry});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const userToken=issueSession(db,user.id);
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'},url=`/api/admin/connectors/fixture/grants/${user.id}`;
    assert.equal((await app.inject({method:'PUT',url,headers,payload:grantPayload(db,user.id,true)})).statusCode,200);
    const pending=executeAuthorizedConnector(db,registry,userToken,'fixture',{mode:'hang'});await started;
    assert.equal((await app.inject({method:'PUT',url,headers,payload:grantPayload(db,user.id,false)})).statusCode,200);
    await assert.rejects(pending,/cancelled|denied/);await settled;
    assert.deepEqual(await r.execute('fixture',{value:'slot released'}),{value:'slot released'});
  }finally{await app.close();}
});

test('session logout cancels an active trusted worker', {timeout:10000}, async()=>{
  const db=openDatabase(':memory:'),r=runner({maxConcurrent:1,timeoutMs:5000}),registry=new ConnectorRegistry();let onStarted,onSettled;
  const started=new Promise(resolve=>{onStarted=resolve;}),settled=new Promise(resolve=>{onSettled=resolve;});
  registry.register({id:'fixture',version:1,environment:'server'},{execute:(input,context)=>{const task=r.execute('fixture',input,{signal:context.signal});task.then(onSettled,onSettled);onStarted();return task;}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const token=issueSession(db,user.id);
    db.prepare('INSERT INTO connector_grants(connector_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run('fixture',user.id,admin.id,Date.now());
    const pending=executeAuthorizedConnector(db,registry,token,'fixture',{mode:'hang'});await started;
    revokeSession(db,token);
    await assert.rejects(pending,/cancelled|denied/);await settled;
    assert.deepEqual(await r.execute('fixture',{value:'slot released'}),{value:'slot released'});
    await assert.rejects(executeAuthorizedConnector(db,registry,token,'fixture',{}),/denied/);
  }finally{db.close();}
});

test('session expiry suppresses a result even before the polling interval',async()=>{
  const db=openDatabase(':memory:'),registry=new ConnectorRegistry();let onStarted,release;
  const started=new Promise(resolve=>{onStarted=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  registry.register({id:'fixture',version:1,environment:'server'},{execute:async(_input,context)=>{assert.equal('sessionToken' in context,false);onStarted();await gate;return 'stale';}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const token=issueSession(db,user.id);
    db.prepare('INSERT INTO connector_grants(connector_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run('fixture',user.id,admin.id,Date.now());
    const pending=executeAuthorizedConnector(db,registry,token,'fixture',{});await started;
    db.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').run(Date.now()-1,createHash('sha256').update(token).digest('hex'));
    release();await assert.rejects(pending,/denied/);
  }finally{release();db.close();}
});

test('revocation followed by regrant cannot release a stale result',async()=>{
  const db=openDatabase(':memory:'),registry=new ConnectorRegistry();let onStarted,release;
  const started=new Promise(resolve=>{onStarted=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  registry.register({id:'fixture',version:1,environment:'server'},{execute:async()=>{onStarted();await gate;return {secret:'stale'};}});
  const app=buildApp(db,{connectorRegistry:registry});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const userToken=issueSession(db,user.id);
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'},url=`/api/admin/connectors/fixture/grants/${user.id}`;
    await app.inject({method:'PUT',url,headers,payload:grantPayload(db,user.id,true)});
    const pending=executeAuthorizedConnector(db,registry,userToken,'fixture',{});await started;
    await app.inject({method:'PUT',url,headers,payload:grantPayload(db,user.id,false)});await app.inject({method:'PUT',url,headers,payload:grantPayload(db,user.id,true)});release();
    await assert.rejects(pending,/denied|cancelled/);
  }finally{release();await app.close();}
});

test('suspension and restoration invalidate a previously running connector',async()=>{
  const db=openDatabase(':memory:'),registry=new ConnectorRegistry();let onStarted,release;
  const started=new Promise(resolve=>{onStarted=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  registry.register({id:'fixture',version:1,environment:'server'},{execute:async()=>{onStarted();await gate;return 'stale';}});
  const app=buildApp(db,{connectorRegistry:registry});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const userToken=issueSession(db,user.id);
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'},url=`/api/admin/connectors/fixture/grants/${user.id}`;
    await app.inject({method:'PUT',url,headers,payload:grantPayload(db,user.id,true)});
    const pending=executeAuthorizedConnector(db,registry,userToken,'fixture',{});await started;
    await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers,payload:{suspended:true}});
    await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers,payload:{suspended:false}});
    await app.inject({method:'PUT',url,headers,payload:grantPayload(db,user.id,true)});release();
    await assert.rejects(pending,/denied|cancelled/);
  }finally{release();await app.close();}
});
