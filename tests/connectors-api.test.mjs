import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {ConnectorRegistry} from '../packages/core/registry.mjs';
import {executeAuthorizedConnector,executeAuthorizedConnectorOperation} from '../server/connectors.mjs';
function grantPayload(db,userId,granted,id='fixture'){
  const expectedEpoch=db.prepare('SELECT COALESCE((SELECT epoch FROM connector_grant_epochs WHERE connector_id=? AND user_id=?),0) AS epoch').get(id,userId).epoch;
  return {granted,expectedEpoch};
}

function operationPayload(db,userId,granted,fingerprint){
  const expectedGrantEpoch=db.prepare('SELECT COALESCE((SELECT epoch FROM connector_grant_epochs WHERE connector_id=? AND user_id=?),0) AS epoch').get('fixture',userId).epoch;
  const expectedOperationEpoch=db.prepare('SELECT COALESCE((SELECT epoch FROM connector_operation_epochs WHERE connector_id=? AND user_id=? AND operation_id=?),0) AS epoch').get('fixture',userId,'lookup').epoch;
  return {granted,expectedGrantEpoch,expectedOperationEpoch,...(granted?{expectedFingerprint:fingerprint}:{})};
}


test('connector catalog is admin-only and MCP execution is unavailable',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try {
    const admin=await createUser(db,'admin','admin-password-long','admin');
    const user=await createUser(db,'user','user-password-long');
    const adminHeaders={cookie:`watcher_session=${issueSession(db,admin.id)}`};
    const userHeaders={cookie:`watcher_session=${issueSession(db,user.id)}`};
    assert.equal((await app.inject({method:'GET',url:'/api/admin/connectors'})).statusCode,401);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/connectors',headers:userHeaders})).statusCode,403);
    const response=await app.inject({method:'GET',url:'/api/admin/connectors',headers:adminHeaders});
    assert.deepEqual(response.json().connectors,[{id:'remote-mcp',version:1,environment:'server',available:false}]);
    assert.equal((await app.inject({method:'POST',url:'/api/connectors/remote-mcp/execute',headers:{...adminHeaders,'x-watcher-request':'1'},payload:{}})).statusCode,404);
  } finally {await app.close();}
});

test('trusted connector grants are administrator managed and enforced at execution',async()=>{
  const db=openDatabase(':memory:'),registry=new ConnectorRegistry();
  registry.register({id:'fixture',version:1,environment:'server',operations:[{id:'lookup',description:'Find fixture',effect:'read-only'}]},{execute:async(input,context)=>({input,actor:context.actorId})});
  registry.register({id:'disabled',version:1,environment:'server'});
  const app=buildApp(db,{connectorRegistry:registry});
  try {
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),other=await createUser(db,'other','other-password-long');
    const adminHeaders={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const userToken=issueSession(db,user.id),otherToken=issueSession(db,other.id);
    const userHeaders={cookie:`watcher_session=${userToken}`,'x-watcher-request':'1'};
    const catalog=await app.inject({method:'GET',url:'/api/admin/connectors',headers:adminHeaders});
    assert.deepEqual(catalog.json().connectors.find(item=>item.id==='fixture').operations,[{id:'lookup',description:'Find fixture',effect:'read-only'}]);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/connectors',headers:userHeaders})).statusCode,403);
    const url=`/api/admin/connectors/fixture/grants/${user.id}`;
    await assert.rejects(executeAuthorizedConnector(db,registry,userToken,'fixture',{},new AbortController().signal),/denied/);
    assert.equal((await app.inject({method:'PUT',url,headers:userHeaders,payload:grantPayload(db,user.id,true)})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/connectors/disabled/grants/${user.id}`,headers:adminHeaders,payload:grantPayload(db,user.id,true)})).statusCode,409);
    assert.equal((await app.inject({method:'PUT',url,headers:adminHeaders,payload:grantPayload(db,user.id,true)})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/connectors/fixture/grants',headers:adminHeaders})).json().grants[0].id,user.id);
    assert.equal((await executeAuthorizedConnector(db,registry,userToken,'fixture',{value:1},new AbortController().signal)).actor,user.id);
    await assert.rejects(executeAuthorizedConnector(db,registry,otherToken,'fixture',{},new AbortController().signal),/denied/);
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:adminHeaders,payload:{suspended:true}})).statusCode,200);
    await assert.rejects(executeAuthorizedConnector(db,registry,userToken,'fixture',{},new AbortController().signal),/denied/);
    assert.equal(db.prepare('SELECT count(*) AS count FROM connector_grants WHERE user_id=?').get(user.id).count,0);
    await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:adminHeaders,payload:{suspended:false}});
    await assert.rejects(executeAuthorizedConnector(db,registry,userToken,'fixture',{},new AbortController().signal),/denied/);
    await app.inject({method:'PUT',url,headers:adminHeaders,payload:grantPayload(db,user.id,true)});
    await app.inject({method:'PUT',url,headers:adminHeaders,payload:grantPayload(db,user.id,false)});
    await assert.rejects(executeAuthorizedConnector(db,registry,userToken,'fixture',{},new AbortController().signal),/denied/);
  } finally {await app.close();}
});


test('connector grant revoked during input serialization prevents adapter dispatch',async()=>{
  const db=openDatabase(':memory:'),registry=new ConnectorRegistry();let calls=0;
  registry.register({id:'fixture',version:1,environment:'server'},{execute:async()=>{calls++;return true;}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),token=issueSession(db,user.id);
    db.prepare('INSERT INTO connector_grants(connector_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run('fixture',user.id,admin.id,Date.now());
    const input={toJSON(){db.prepare('DELETE FROM connector_grants WHERE connector_id=? AND user_id=?').run('fixture',user.id);return {};}};
    await assert.rejects(executeAuthorizedConnector(db,registry,token,'fixture',input),/denied/);assert.equal(calls,0);
    db.prepare('INSERT INTO connector_grants(connector_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run('fixture',user.id,admin.id,Date.now());
    assert.equal(await executeAuthorizedConnector(db,registry,token,'fixture',{}),true);assert.equal(calls,1);
  }finally{db.close();}
});

test('operation grants are admin-managed, scoped and invalidate in-flight results',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-operation-binding-')),path=join(dir,'watcher.sqlite'),db=openDatabase(path),registry=new ConnectorRegistry();let started,release;
  const entered=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  registry.register({id:'fixture',version:2,environment:'server',implementationRevision:'fixture-v1',operations:[{id:'lookup',description:'Find fixture',effect:'read-only',inputSchema:{type:'object'},outputSchema:{type:'object'}}]},{execute:async(_input,context)=>{assert.equal(context.operationId,'lookup');started();await gate;return {value:'fixture'};}});
  const app=buildApp(db,{connectorRegistry:registry});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),other=await createUser(db,'other','other-password-long');
    const adminHeaders={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'},token=issueSession(db,user.id),otherToken=issueSession(db,other.id),userHeaders={cookie:`watcher_session=${token}`,'x-watcher-request':'1'};
    const grant=`/api/admin/connectors/fixture/grants/${user.id}`,operation=`/api/admin/connectors/fixture/operations/lookup/grants/${user.id}`;
    const fingerprint=(await app.inject({method:'GET',url:'/api/admin/connectors/fixture/operations/lookup/grants',headers:adminHeaders})).json().fingerprint;
    assert.equal((await app.inject({method:'PUT',url:operation,headers:userHeaders,payload:operationPayload(db,user.id,true,fingerprint)})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:operation,headers:adminHeaders,payload:operationPayload(db,user.id,true,fingerprint)})).statusCode,404);
    await app.inject({method:'PUT',url:grant,headers:adminHeaders,payload:grantPayload(db,user.id,true)});
    await assert.rejects(executeAuthorizedConnectorOperation(db,registry,token,'fixture','lookup',{}),/denied/);
    assert.equal((await app.inject({method:'PUT',url:operation,headers:adminHeaders,payload:operationPayload(db,user.id,true,fingerprint)})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/connectors/fixture/operations/lookup/grants',headers:adminHeaders})).json().grants[0].id,user.id);
    const revisionRegistry=new ConnectorRegistry();
    revisionRegistry.register({id:'fixture',version:2,environment:'server',implementationRevision:'fixture-v2',operations:[{id:'lookup',description:'Find fixture',effect:'read-only',inputSchema:{type:'object'},outputSchema:{type:'object'}}]},{execute:async()=>({})});
    await assert.rejects(executeAuthorizedConnectorOperation(db,revisionRegistry,token,'fixture','lookup',{}),/denied/);
    const changedRegistry=new ConnectorRegistry();
    changedRegistry.register({id:'fixture',version:2,environment:'server',implementationRevision:'fixture-v1',operations:[{id:'lookup',description:'Changed operation',effect:'writes',inputSchema:{type:'object'},outputSchema:{type:'object'}}]},{execute:async()=>({})});
    await assert.rejects(executeAuthorizedConnectorOperation(db,changedRegistry,token,'fixture','lookup',{}),/denied/);
    const changedApp=buildApp(openDatabase(path),{connectorRegistry:changedRegistry});
    try{
      const listing=(await changedApp.inject({method:'GET',url:'/api/admin/connectors/fixture/operations/lookup/grants',headers:adminHeaders})).json();assert.deepEqual(listing.grants,[]);assert.equal(listing.staleGrants[0].id,user.id);
      assert.equal((await changedApp.inject({method:'PUT',url:operation,headers:adminHeaders,payload:operationPayload(db,user.id,true,fingerprint)})).statusCode,409);
      assert.equal((await changedApp.inject({method:'PUT',url:operation,headers:adminHeaders,payload:operationPayload(db,user.id,true,listing.fingerprint)})).statusCode,200);
      await assert.rejects(executeAuthorizedConnectorOperation(db,registry,token,'fixture','lookup',{}),/denied/);
      assert.deepEqual(await executeAuthorizedConnectorOperation(db,changedRegistry,token,'fixture','lookup',{}),{});
    }finally{await changedApp.close();}
    assert.equal((await app.inject({method:'PUT',url:operation,headers:adminHeaders,payload:operationPayload(db,user.id,true,fingerprint)})).statusCode,200);

    await assert.rejects(executeAuthorizedConnectorOperation(db,registry,otherToken,'fixture','lookup',{}),/denied/);
    const pending=executeAuthorizedConnectorOperation(db,registry,token,'fixture','lookup',{});await entered;
    await app.inject({method:'PUT',url:operation,headers:adminHeaders,payload:operationPayload(db,user.id,false)});await app.inject({method:'PUT',url:operation,headers:adminHeaders,payload:operationPayload(db,user.id,true,fingerprint)});release();
    await assert.rejects(pending,/denied|cancelled/);
    assert.deepEqual(await executeAuthorizedConnectorOperation(db,registry,token,'fixture','lookup',{}),{value:'fixture'});
    await app.inject({method:'PUT',url:grant,headers:adminHeaders,payload:grantPayload(db,user.id,false)});await app.inject({method:'PUT',url:grant,headers:adminHeaders,payload:grantPayload(db,user.id,true)});
    await assert.rejects(executeAuthorizedConnectorOperation(db,registry,token,'fixture','lookup',{}),/denied/);
    assert.equal((await app.inject({method:'POST',url:'/api/connectors/fixture/execute',headers:adminHeaders,payload:{}})).statusCode,404);
  }finally{release();await app.close();rmSync(dir,{recursive:true,force:true});}
});

test('stale trusted connector and operation grants cannot undo later administrator changes',async()=>{
  const db=openDatabase(':memory:'),registry=new ConnectorRegistry();
  registry.register({id:'fixture',version:2,environment:'server',implementationRevision:'fixture-v1',operations:[{id:'lookup',description:'Find fixture',effect:'read-only',inputSchema:{type:'object'},outputSchema:{type:'object'}}]},{execute:async()=>({})});
  const app=buildApp(db,{connectorRegistry:registry});try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'},base='/api/admin/connectors/fixture',grant=`${base}/grants/${user.id}`,operation=`${base}/operations/lookup/grants/${user.id}`;
    const initial=(await app.inject({method:'GET',url:`${base}/grants`,headers})).json(),epoch=initial.accounts.find(account=>account.id===user.id).epoch;
    assert.equal((await app.inject({method:'PUT',url:grant,headers,payload:{granted:true,expectedEpoch:epoch}})).statusCode,200);
    assert.equal((await app.inject({method:'PUT',url:grant,headers,payload:{granted:false,expectedEpoch:epoch}})).statusCode,409);
    const op=(await app.inject({method:'GET',url:`${base}/operations/lookup/grants`,headers})).json(),state=op.accounts.find(account=>account.id===user.id);
    const request={granted:true,expectedFingerprint:op.fingerprint,expectedGrantEpoch:state.grantEpoch,expectedOperationEpoch:state.operationEpoch};
    assert.equal((await app.inject({method:'PUT',url:operation,headers,payload:request})).statusCode,200);
    assert.equal((await app.inject({method:'PUT',url:operation,headers,payload:{granted:false,expectedGrantEpoch:state.grantEpoch,expectedOperationEpoch:state.operationEpoch}})).statusCode,409);
    const beforeRevoke=(await app.inject({method:'GET',url:`${base}/operations/lookup/grants`,headers})).json(),prior=beforeRevoke.accounts.find(account=>account.id===user.id);
    assert.equal((await app.inject({method:'PUT',url:grant,headers,payload:grantPayload(db,user.id,false)})).statusCode,200);
    assert.equal((await app.inject({method:'PUT',url:grant,headers,payload:grantPayload(db,user.id,true)})).statusCode,200);
    assert.equal((await app.inject({method:'PUT',url:operation,headers,payload:{granted:true,expectedFingerprint:op.fingerprint,expectedGrantEpoch:prior.grantEpoch,expectedOperationEpoch:prior.operationEpoch}})).statusCode,409);
    assert.equal(db.prepare('SELECT count(*) AS n FROM connector_operation_grants WHERE connector_id=? AND user_id=?').get('fixture',user.id).n,0);
    assert.equal((await app.inject({method:'PUT',url:grant,headers,payload:{granted:true}})).statusCode,400);
  }finally{await app.close();}
});
