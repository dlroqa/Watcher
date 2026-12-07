import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

test('administrators manage accounts with isolation and last-admin protection',async()=>{
  const db=openDatabase(':memory:');
  const app=buildApp(db);
  try {
    const admin=await createUser(db,'admin','admin-password-long','admin');
    const regular=await createUser(db,'regular','regular-password-long');
    const adminCookie=`watcher_session=${issueSession(db,admin.id)}`;
    const userCookie=`watcher_session=${issueSession(db,regular.id)}`;
    const headers={cookie:adminCookie,'x-watcher-request':'1'};
    assert.equal((await app.inject({method:'GET',url:'/api/admin/users'})).statusCode,401);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/users',headers:{cookie:userCookie}})).statusCode,403);
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/users/${regular.id}`,headers:{cookie:adminCookie},payload:{suspended:true}})).statusCode,403);
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/users/${admin.id}`,headers,payload:{role:'user'}})).statusCode,409);
    let response=await app.inject({method:'POST',url:'/api/admin/users',headers,payload:{username:'newuser',password:'new-password-long'}});
    assert.equal(response.statusCode,201);
    assert.equal((await app.inject({method:'POST',url:'/api/admin/users',headers,payload:{username:'NEWUSER',password:'new-password-long'}})).statusCode,409);
    response=await app.inject({method:'GET',url:'/api/admin/users',headers});
    assert.equal(response.json().users.length,3);
    assert.ok(response.json().users.every(user=>!('password_hash' in user)));
    response=await app.inject({method:'PATCH',url:`/api/admin/users/${regular.id}`,headers,payload:{suspended:true}});
    assert.equal(response.statusCode,200);
    assert.equal((await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie:userCookie}})).statusCode,401);
    await app.inject({method:'PATCH',url:`/api/admin/users/${regular.id}`,headers,payload:{suspended:false}});
    assert.equal((await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie:userCookie}})).statusCode,401);
  } finally {await app.close();}
});

test('operational summary is admin-only, omits sensitive configuration and ignores expired leases',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db,{localInferenceSocket:'/private/fixture.sock',enableLocalEmbeddings:true});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const ah={cookie:`watcher_session=${issueSession(db,admin.id)}`},uh={cookie:`watcher_session=${issueSession(db,user.id)}`},url='/api/admin/operations';
    assert.equal((await app.inject({method:'GET',url})).statusCode,401);
    assert.equal((await app.inject({method:'GET',url,headers:uh})).statusCode,403);
    const now=Date.now();db.prepare('INSERT INTO local_inference_leases VALUES(?,?)').run('active',now+60000);db.prepare('INSERT INTO local_inference_leases VALUES(?,?)').run('expired',now-1);
    db.prepare('INSERT INTO mcp_leases VALUES(?,?)').run('active-mcp',now+60000);
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','name','https://secret.example','ciphertext');
    const day=new Date(now).toISOString().slice(0,10),previousDay=new Date(now-86400000).toISOString().slice(0,10);
    const usage=db.prepare('INSERT INTO usage_daily VALUES(?,?,?)'),mcp=db.prepare('INSERT INTO mcp_usage VALUES(?,?,?)');
    usage.run(admin.id,day,3);usage.run(user.id,day,2);usage.run(user.id,previousDay,99);mcp.run(user.id,day,4);mcp.run(admin.id,previousDay,99);
    const response=await app.inject({method:'GET',url,headers:ah});assert.equal(response.statusCode,200);assert.equal(response.headers['cache-control'],'no-store');
    assert.deepEqual(response.json(),{stage:'pre-alpha',schema:23,localSocketConfigured:true,localEmbeddingsEnabled:true,activeLocalLeases:1,activeMcpLeases:1,enabledProviders:1,usageDay:day,inferenceRequests:5,mcpToolCalls:4});
    assert.doesNotMatch(response.body,/fixture\.sock|secret\.example|ciphertext|username/);
  }finally{await app.close();}
});

test('administrators can remove only disabled models and associated evidence',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const token=issueSession(db,admin.id),ah={cookie:`watcher_session=${token}`,'x-watcher-request':'1'},uh={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Provider','https://example.com','cipher');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    db.prepare("INSERT INTO model_capabilities VALUES('model','embeddings')").run();db.prepare("INSERT INTO model_checks VALUES('model','hash',1)").run();
    const url='/api/admin/providers/provider/models/model',remove=headers=>app.inject({method:'DELETE',url,headers});
    assert.equal((await remove({})).statusCode,401);assert.equal((await remove(uh)).statusCode,403);assert.equal((await remove({cookie:ah.cookie})).statusCode,403);
    assert.equal((await remove(ah)).statusCode,409);
    assert.equal((await app.inject({method:'DELETE',url:'/api/admin/providers/other/models/model',headers:ah})).statusCode,404);
    await app.inject({method:'PATCH',url,headers:ah,payload:{enabled:false}});
    assert.equal((await remove(ah)).statusCode,204);assert.equal((await remove(ah)).statusCode,404);
    assert.equal(db.prepare("SELECT count(*) AS n FROM model_capabilities WHERE model_id='model'").get().n,0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM model_checks WHERE model_id='model'").get().n,0);
    assert.ok(db.prepare("SELECT epoch FROM model_security_epochs WHERE model_id='model'").get().epoch>0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='model.delete:model'").get().n,1);
    const recreated=await app.inject({method:'POST',url:'/api/admin/providers/provider/models',headers:ah,payload:{model:'fixture'}});assert.equal(recreated.statusCode,201);assert.notEqual(recreated.json().model.id,'model');
  }finally{await app.close();}
});

test('provider removal requires admin, disabled provider and no registered models',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const token=issueSession(db,admin.id),ah={cookie:`watcher_session=${token}`,'x-watcher-request':'1'},uh={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('cloud','Cloud','https://example.com','encrypted-fixture');
    db.prepare("INSERT INTO provider_options VALUES('cloud','max_tokens')").run();db.prepare("INSERT INTO models VALUES('model','cloud','fixture',0)").run();
    const url='/api/admin/providers/cloud',remove=headers=>app.inject({method:'DELETE',url,headers});
    assert.equal((await remove({})).statusCode,401);assert.equal((await remove(uh)).statusCode,403);assert.equal((await remove({cookie:ah.cookie})).statusCode,403);
    assert.equal((await remove(ah)).statusCode,409);
    assert.equal((await app.inject({method:'PATCH',url,headers:ah,payload:{enabled:false}})).statusCode,200);
    assert.equal((await remove(ah)).statusCode,409);assert.equal(db.prepare("SELECT credential_ciphertext FROM providers WHERE id='cloud'").get().credential_ciphertext,'encrypted-fixture');
    assert.equal((await app.inject({method:'DELETE',url:'/api/admin/providers/cloud/models/model',headers:ah})).statusCode,204);
    const removed=await remove(ah);assert.equal(removed.statusCode,204);assert.equal((await remove(ah)).statusCode,404);
    assert.equal(db.prepare("SELECT count(*) AS n FROM providers WHERE id='cloud'").get().n,0);assert.equal(db.prepare("SELECT count(*) AS n FROM provider_options WHERE provider_id='cloud'").get().n,0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='provider.delete:cloud'").get().n,1);
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,0)').run('local','Local','local-socket','');db.prepare('INSERT INTO local_providers VALUES(?)').run('local');
    assert.equal((await app.inject({method:'DELETE',url:'/api/admin/providers/local',headers:ah})).statusCode,204);assert.equal(db.prepare("SELECT count(*) AS n FROM local_providers WHERE provider_id='local'").get().n,0);
  }finally{await app.close();}
});
