import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {TrustedConnectorRunner} from '../server/trusted-connector-runner.mjs';
import {ConnectorRegistry} from '../packages/core/registry.mjs';
import {openDatabase} from '../server/database.mjs';
import {createUser} from '../server/auth.mjs';
import {executeAuthorizedConnector} from '../server/connectors.mjs';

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

test('server authorization is checked before an allowlisted worker runs',async()=>{
  const db=openDatabase(':memory:'),r=runner(),registry=new ConnectorRegistry();
  registry.register({id:'fixture',version:1,environment:'server'},{execute:(input,context)=>r.execute('fixture',input,{signal:context.signal})});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),other=await createUser(db,'other','other-password-long');
    db.prepare('INSERT INTO connector_grants(connector_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run('fixture',user.id,admin.id,Date.now());
    assert.deepEqual(await executeAuthorizedConnector(db,registry,user.id,'fixture',{value:'allowed'}),{value:'allowed'});
    await assert.rejects(executeAuthorizedConnector(db,registry,other.id,'fixture',{value:'denied'}),/denied/);
    db.prepare('UPDATE users SET suspended=1 WHERE id=?').run(user.id);
    await assert.rejects(executeAuthorizedConnector(db,registry,user.id,'fixture',{}),/denied/);
  }finally{db.close();}
});
