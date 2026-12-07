import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {ConnectorRegistry} from '../packages/core/registry.mjs';
import {executeAuthorizedConnector} from '../server/connectors.mjs';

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
    assert.equal((await app.inject({method:'PUT',url,headers:userHeaders,payload:{granted:true}})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/connectors/disabled/grants/${user.id}`,headers:adminHeaders,payload:{granted:true}})).statusCode,409);
    assert.equal((await app.inject({method:'PUT',url,headers:adminHeaders,payload:{granted:true}})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/connectors/fixture/grants',headers:adminHeaders})).json().grants[0].id,user.id);
    assert.equal((await executeAuthorizedConnector(db,registry,userToken,'fixture',{value:1},new AbortController().signal)).actor,user.id);
    await assert.rejects(executeAuthorizedConnector(db,registry,otherToken,'fixture',{},new AbortController().signal),/denied/);
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:adminHeaders,payload:{suspended:true}})).statusCode,200);
    await assert.rejects(executeAuthorizedConnector(db,registry,userToken,'fixture',{},new AbortController().signal),/denied/);
    assert.equal(db.prepare('SELECT count(*) AS count FROM connector_grants WHERE user_id=?').get(user.id).count,0);
    await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:adminHeaders,payload:{suspended:false}});
    await assert.rejects(executeAuthorizedConnector(db,registry,userToken,'fixture',{},new AbortController().signal),/denied/);
    await app.inject({method:'PUT',url,headers:adminHeaders,payload:{granted:true}});
    await app.inject({method:'PUT',url,headers:adminHeaders,payload:{granted:false}});
    await assert.rejects(executeAuthorizedConnector(db,registry,userToken,'fixture',{},new AbortController().signal),/denied/);
  } finally {await app.close();}
});
