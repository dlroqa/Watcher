import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession,revokeSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {decryptCredential} from '../server/secrets.mjs';
import {rotateProviderKey} from '../server/rotate-key.mjs';

async function approvedCall(app,url,headers,payload){
  const approval=await app.inject({method:'POST',url:url.replace(/\/call$/,'/approvals'),headers,payload});
  if(approval.statusCode!==201)return approval;
  return app.inject({method:'POST',url,headers,payload:{...payload,approval:approval.json().approval}});
}

test('MCP connection management is admin-only, encrypts credentials and rotates keys atomically',async()=>{
  const oldKey=randomBytes(32).toString('hex'),newKey=randomBytes(32).toString('hex'),previous=process.env.WATCHER_SECRET_KEY;
  process.env.WATCHER_SECRET_KEY=oldKey;
  let transportOptions,methods=[];
  const mcpTransportFactory=(endpoint,options)=>{transportOptions={endpoint,...options};return {request:async message=>{methods.push(message.method);return {jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/call'?{content:[{type:'text',text:'fixture result'}]}:{tools:[{name:'test_tool',description:'untrusted',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value']}}]}};},notify:async message=>methods.push(message.method)};};
  const db=openDatabase(':memory:'),app=buildApp(db,{mcpTransportFactory});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'});
    const adminHeaders=headers(admin.id),userHeaders=headers(user.id),url='/api/admin/mcp-connections';
    assert.equal((await app.inject({method:'GET',url})).statusCode,401);
    assert.equal((await app.inject({method:'POST',url,headers:userHeaders,payload:{name:'No',endpoint:'https://example.com/mcp'}})).statusCode,403);
    for(const endpoint of ['http://example.com/mcp','https://127.0.0.1/mcp','https://example.com/mcp?secret=x'])assert.equal((await app.inject({method:'POST',url,headers:adminHeaders,payload:{name:'Bad',endpoint}})).statusCode,400);
    assert.equal((await app.inject({method:'POST',url,headers:adminHeaders,payload:{name:'Bad\u202ename',endpoint:'https://example.com/mcp'}})).statusCode,400);
    for(const credential of ['bad\u0000token','bad\u0001token','bad\u007ftoken','bad🙂token','x'.repeat(4097)]){
      const rejected=await app.inject({method:'POST',url,headers:adminHeaders,payload:{name:'Bad',endpoint:'https://example.com/mcp',credential}});assert.equal(rejected.statusCode,400);assert.doesNotMatch(rejected.body,/bad/);
    }
    const created=await app.inject({method:'POST',url,headers:adminHeaders,payload:{name:'Remote',endpoint:'https://example.com/mcp',credential:'sensitive-token'}});
    assert.equal(created.statusCode,201);assert.equal(created.body.includes('sensitive-token'),false);
    const id=created.json().connection.id,row=db.prepare('SELECT * FROM mcp_connections WHERE id=?').get(id);
    assert.notEqual(row.credential_ciphertext,'sensitive-token');assert.equal(decryptCredential(row.credential_ciphertext,`mcp:${id}`,oldKey),'sensitive-token');
    for(const credential of ['bad\u0000token','bad\u0001token','bad\u007ftoken','bad🙂token']){
      const rejected=await app.inject({method:'PUT',url:`${url}/${id}/credential`,headers:adminHeaders,payload:{credential}});assert.equal(rejected.statusCode,400);assert.doesNotMatch(rejected.body,/bad/);
      assert.equal(db.prepare('SELECT credential_ciphertext FROM mcp_connections WHERE id=?').get(id).credential_ciphertext,row.credential_ciphertext);
    }

    assert.equal((await app.inject({method:'GET',url,headers:adminHeaders})).body.includes('sensitive-token'),false);
    const checkUrl=`${url}/${id}/check`;
    assert.equal((await app.inject({method:'POST',url:checkUrl,headers:userHeaders,payload:{}})).statusCode,403);
    assert.deepEqual(methods,[]);
    const checked=await app.inject({method:'POST',url:checkUrl,headers:adminHeaders,payload:{}});
    assert.equal(checked.statusCode,200);assert.deepEqual(checked.json(),{tools:[{name:'test_tool'}]});
    assert.deepEqual(methods,['initialize','notifications/initialized','tools/list']);
    assert.deepEqual(transportOptions,{endpoint:'https://example.com/mcp',credential:'sensitive-token'});
    const grantUrl=`${url}/${id}/grants/${user.id}`,grantsUrl=`${url}/${id}/grants`;
    const grantPayload=granted=>({granted,expectedConnectionEpoch:db.prepare('SELECT epoch FROM mcp_connection_epochs WHERE connection_id=?').get(id).epoch,expectedGrantEpoch:db.prepare('SELECT COALESCE((SELECT epoch FROM mcp_grant_epochs WHERE connection_id=? AND user_id=?),0) AS epoch').get(id,user.id).epoch});
    const userUrl='/api/mcp-connections',discoverUrl=`${userUrl}/${id}/tools`,callUrl=`${userUrl}/${id}/call`,payload={name:'test_tool',arguments:{value:'test'},reviewHash:'0'.repeat(64)};
    assert.equal((await app.inject({method:'GET',url:userUrl})).statusCode,401);
    assert.deepEqual((await app.inject({method:'GET',url:userUrl,headers:userHeaders})).json().connections,[]);
    assert.equal((await app.inject({method:'POST',url:discoverUrl,headers:userHeaders,payload:{}})).statusCode,404);
    assert.equal((await approvedCall(app,callUrl,userHeaders,payload)).statusCode,404);
    assert.equal((await app.inject({method:'PUT',url:grantUrl,headers:userHeaders,payload:grantPayload(true)})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:grantUrl,headers:adminHeaders,payload:grantPayload(true)})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:grantsUrl,headers:adminHeaders})).json().grants[0].id,user.id);
    assert.deepEqual((await app.inject({method:'GET',url:userUrl,headers:userHeaders})).json().connections,[{id,name:'Remote'}]);
    const reviewed=(await app.inject({method:'POST',url:discoverUrl,headers:userHeaders,payload:{}})).json().tools[0];
    assert.equal(reviewed.name,'test_tool');assert.equal(reviewed.description,'untrusted');assert.equal(reviewed.inputSchema.properties.value.type,'string');
    assert.equal((await approvedCall(app,callUrl,userHeaders,payload)).statusCode,409);
    payload.reviewHash=reviewed.reviewHash;
    assert.equal((await approvedCall(app,callUrl,userHeaders,{...payload,arguments:{value:42}})).statusCode,422);
    assert.equal(methods.filter(method=>method==='tools/call').length,0);
    assert.equal((await approvedCall(app,callUrl,userHeaders,{...payload,name:'unknown'})).statusCode,404);
    const called=await approvedCall(app,callUrl,userHeaders,payload);
    assert.equal(called.statusCode,200);assert.equal(called.json().result.content[0].text,'fixture result');
    const usage=(await app.inject({method:'GET',url:'/api/usage',headers:userHeaders})).json(),count=db.prepare('SELECT calls FROM mcp_usage WHERE user_id=? AND day=?').get(user.id,new Date().toISOString().slice(0,10)).calls;
    assert.equal(usage.mcpUsed,count);assert.equal(usage.mcpLimit,100);assert.equal((await app.inject({method:'GET',url:'/api/usage',headers:adminHeaders})).json().mcpUsed,0);
    db.prepare('UPDATE mcp_usage SET calls=100 WHERE user_id=?').run(user.id);
    assert.equal((await approvedCall(app,callUrl,userHeaders,payload)).statusCode,429);
    assert.equal((await app.inject({method:'GET',url:'/api/usage',headers:userHeaders})).json().mcpUsed,100);
    assert.equal((await app.inject({method:'PUT',url:grantUrl,headers:adminHeaders,payload:grantPayload(false)})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:grantsUrl,headers:adminHeaders})).json().grants.length,0);
    assert.equal((await app.inject({method:'POST',url:discoverUrl,headers:userHeaders,payload:{}})).statusCode,404);
    assert.equal((await approvedCall(app,callUrl,userHeaders,payload)).statusCode,404);
    await app.inject({method:'PUT',url:grantUrl,headers:adminHeaders,payload:grantPayload(true)});
    await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:adminHeaders,payload:{suspended:true}});
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_grants WHERE user_id=?').get(user.id).n,0);
    assert.equal((await app.inject({method:'PUT',url:grantUrl,headers:adminHeaders,payload:grantPayload(true)})).statusCode,404);
    await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:adminHeaders,payload:{suspended:false}});
    await app.inject({method:'PUT',url:grantUrl,headers:adminHeaders,payload:grantPayload(true)});
    assert.throws(()=>rotateProviderKey(db,randomBytes(32).toString('hex'),newKey));
    assert.equal(db.prepare('SELECT credential_ciphertext FROM mcp_connections WHERE id=?').get(id).credential_ciphertext,row.credential_ciphertext);
    rotateProviderKey(db,oldKey,newKey);
    assert.equal(decryptCredential(db.prepare('SELECT credential_ciphertext FROM mcp_connections WHERE id=?').get(id).credential_ciphertext,`mcp:${id}`,newKey),'sensitive-token');
    process.env.WATCHER_SECRET_KEY=newKey;
    const credentialUrl=`${url}/${id}/credential`,epoch=()=>db.prepare('SELECT epoch FROM mcp_connection_epochs WHERE connection_id=?').get(id).epoch;
    assert.equal((await app.inject({method:'PUT',url:credentialUrl,headers:headers(user.id),payload:{credential:'unauthorized'}})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:credentialUrl,headers:adminHeaders,payload:{credential:'bad\nvalue'}})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url:credentialUrl,headers:adminHeaders,payload:{credential:'new-token',expectedEpoch:epoch()}})).statusCode,204);
    assert.equal(decryptCredential(db.prepare('SELECT credential_ciphertext FROM mcp_connections WHERE id=?').get(id).credential_ciphertext,`mcp:${id}`,newKey),'new-token');
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_grants WHERE connection_id=? AND user_id=?').get(id,user.id).n,1);
    assert.equal((await app.inject({method:'GET',url,headers:adminHeaders})).body.includes('new-token'),false);
    assert.equal((await app.inject({method:'PUT',url:credentialUrl,headers:adminHeaders,payload:{credential:null,expectedEpoch:epoch()}})).statusCode,204);
    assert.equal(db.prepare('SELECT credential_ciphertext FROM mcp_connections WHERE id=?').get(id).credential_ciphertext,null);
    assert.equal((await app.inject({method:'DELETE',url:`${url}/${id}`,headers:headers(user.id)})).statusCode,403);
    assert.equal((await app.inject({method:'DELETE',url:`${url}/${id}`,headers:adminHeaders})).statusCode,204);
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_grants WHERE connection_id=?').get(id).n,0);
    assert.equal((await app.inject({method:'GET',url,headers:adminHeaders})).json().connections.length,0);
  }finally{await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});

test('MCP discovery is rate limited per authorized account, separately from administrator checks',async()=>{
  const db=openDatabase(':memory:');let requests=0;
  const factory=()=>({request:async message=>{requests++;return {jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:{tools:[]}};},notify:async()=>{}});
  const app=buildApp(db,{mcpTransportFactory:factory});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),other=await createUser(db,'other','other-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),adminHeaders=headers(admin.id),userHeaders=headers(user.id),otherHeaders=headers(other.id);
    db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('connection','Fixture','https://example.com/mcp');
    const grant=db.prepare('INSERT INTO mcp_grants(connection_id,user_id,granted_by,created_at) VALUES(?,?,?,?)');grant.run('connection',user.id,admin.id,Date.now());grant.run('connection',other.id,admin.id,Date.now());
    const discover='/api/mcp-connections/connection/tools',check='/api/admin/mcp-connections/connection/check';
    for(let i=0;i<10;i++)assert.equal((await app.inject({method:'POST',url:discover,headers:userHeaders,payload:{}})).statusCode,200);
    const before=requests,limited=await app.inject({method:'POST',url:discover,headers:userHeaders,payload:{}});
    assert.equal(limited.statusCode,429);assert.ok(Number(limited.headers['retry-after'])>0);assert.equal(requests,before);
    assert.equal((await app.inject({method:'POST',url:discover,headers:otherHeaders,payload:{}})).statusCode,200);
    for(let i=0;i<10;i++)assert.equal((await app.inject({method:'POST',url:check,headers:adminHeaders,payload:{}})).statusCode,200);
    assert.equal((await app.inject({method:'POST',url:check,headers:adminHeaders,payload:{}})).statusCode,429);
  }finally{await app.close();}
});

test('a revoked and restored MCP grant cannot authorize old discovery or tool work',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-epoch-')),path=join(dir,'db.sqlite');let target,onStarted,release,gate,calls=0;
  const tool={name:'fixture',description:'',inputSchema:{type:'object'}};
  const factory=()=>({request:async message=>{if(message.method==='tools/call')calls++;if(message.method===target){onStarted();await gate;}return {jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools:[tool]}:{content:[{type:'text',text:'stale-result'}]}};},notify:async()=>{}});
  const db=openDatabase(path),other=openDatabase(path),app=buildApp(db,{mcpTransportFactory:factory});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('connection','Fixture','https://example.com/mcp');
    db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run('connection',user.id,admin.id,Date.now());
    const headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    for(const mode of ['discovery','before-call','during-call']){
      target=null;const reviewHash=(await app.inject({method:'POST',url:'/api/mcp-connections/connection/tools',headers,payload:{}})).json().tools[0].reviewHash;
      target=mode==='during-call'?'tools/call':'tools/list';const started=new Promise(resolve=>{onStarted=resolve;});gate=new Promise(resolve=>{release=resolve;});
      const url=`/api/mcp-connections/connection/${mode==='discovery'?'tools':'call'}`,details={name:'fixture',arguments:{},reviewHash};
      const pending=mode==='discovery'?app.inject({method:'POST',url,headers,payload:{}}):approvedCall(app,url,headers,details);
      await started;other.exec('BEGIN IMMEDIATE');other.prepare('DELETE FROM mcp_grants WHERE connection_id=? AND user_id=?').run('connection',user.id);other.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run('connection',user.id,admin.id,Date.now());other.exec('COMMIT');release();
      const response=await pending;assert.notEqual(response.statusCode,200);assert.doesNotMatch(response.body,/stale-result/);
      assert.equal(calls,mode==='during-call'?1:0);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_leases').get().n,0);
  }finally{release?.();await app.close();other.close();rmSync(dir,{recursive:true,force:true});}
});


test('admin MCP checks discard responses after cross-instance authorization or connection changes',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-admin-mcp-race-')),path=join(dir,'watcher.sqlite');
  const db=openDatabase(path),other=openDatabase(path);
  let release,started;
  const factory=()=>({request:async message=>{
    if(message.method==='initialize')return {jsonrpc:'2.0',id:message.id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}};
    started();await new Promise(resolve=>{release=resolve;});
    return {jsonrpc:'2.0',id:message.id,result:{tools:[{name:'private_fixture',inputSchema:{type:'object'}}]}};
  },notify:async()=>{}});
  const app=buildApp(db,{mcpTransportFactory:factory});
  try{
    const admin=await createUser(db,'raceadmin','admin-password-long','admin');
    db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('race','Fixture','https://example.com/mcp');
    for(const change of ['role','credential','replacement','session']){
      const token=issueSession(db,admin.id),headers={cookie:`watcher_session=${token}`,'x-watcher-request':'1'};
      const ready=new Promise(resolve=>{started=resolve;});
      const pending=app.inject({method:'POST',url:'/api/admin/mcp-connections/race/check',headers,payload:{}});
      await ready;
      if(change==='role')other.exec("UPDATE users SET role='user' WHERE id='"+admin.id+"'; UPDATE users SET role='admin' WHERE id='"+admin.id+"';");
      if(change==='credential')other.exec("UPDATE mcp_connections SET credential_ciphertext='temporary' WHERE id='race'; UPDATE mcp_connections SET credential_ciphertext=NULL WHERE id='race';");
      if(change==='replacement')other.exec("DELETE FROM mcp_connections WHERE id='race'; INSERT INTO mcp_connections(id,name,endpoint) VALUES('race','Fixture','https://example.com/mcp');");
      if(change==='session')revokeSession(other,token);
      release();
      const response=await pending;
      assert.equal(response.statusCode,403,change);assert.equal(response.body.includes('private_fixture'),false,change);
      assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_leases').get().n,0,change);
    }
  }finally{await app.close();other.close();rmSync(dir,{recursive:true,force:true});}
});


test('restored MCP connection configuration cannot authorize old discovery or tool work',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-config-epoch-')),path=join(dir,'db.sqlite');let target,onStarted,release,gate,calls=0;
  const tool={name:'fixture',description:'',inputSchema:{type:'object'}};
  const factory=()=>({request:async message=>{if(message.method==='tools/call')calls++;if(message.method===target){onStarted();await gate;}return {jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools:[tool]}:{content:[{type:'text',text:'stale-result'}]}};},notify:async()=>{}});
  const db=openDatabase(path),other=openDatabase(path),app=buildApp(db,{mcpTransportFactory:factory});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('connection','Fixture','https://example.com/mcp');
    db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run('connection',user.id,admin.id,Date.now());
    const headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    for(const change of ['credential','endpoint'])for(const mode of ['discovery','before-call','during-call']){
      target=null;const reviewHash=(await app.inject({method:'POST',url:'/api/mcp-connections/connection/tools',headers,payload:{}})).json().tools[0].reviewHash;
      target=mode==='during-call'?'tools/call':'tools/list';const started=new Promise(resolve=>{onStarted=resolve;});gate=new Promise(resolve=>{release=resolve;});const before=calls;
      const url=`/api/mcp-connections/connection/${mode==='discovery'?'tools':'call'}`,details={name:'fixture',arguments:{},reviewHash};
      const pending=mode==='discovery'?app.inject({method:'POST',url,headers,payload:{}}):approvedCall(app,url,headers,details);
      await started;other.exec('BEGIN IMMEDIATE');
      if(change==='credential')other.exec("UPDATE mcp_connections SET credential_ciphertext='temporary' WHERE id='connection'; UPDATE mcp_connections SET credential_ciphertext=NULL WHERE id='connection';");
      else other.exec("UPDATE mcp_connections SET endpoint='https://other.example/mcp' WHERE id='connection'; UPDATE mcp_connections SET endpoint='https://example.com/mcp' WHERE id='connection';");
      other.exec('COMMIT');release();
      const response=await pending;assert.notEqual(response.statusCode,200,`${change} ${mode}`);assert.doesNotMatch(response.body,/stale-result/);
      assert.equal(calls-before,mode==='during-call'?1:0);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_leases').get().n,0);
  }finally{release?.();await app.close();other.close();rmSync(dir,{recursive:true,force:true});}
});


test('MCP reviews are bound to session, connection and authorization state',async()=>{
  let calls=0;const tool={name:'fixture',description:'Review me',inputSchema:{type:'object'}};
  const factory=()=>({request:async message=>{if(message.method==='tools/call')calls++;return {jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools:[tool]}:{content:[{type:'text',text:'ok'}]}};},notify:async()=>{}});
  const db=openDatabase(':memory:'),app=buildApp(db,{mcpTransportFactory:factory});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),other=await createUser(db,'other','other-password-long');
    for(const id of ['first','second']){db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run(id,id,'https://example.com/mcp');for(const actor of [user,other])db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run(id,actor.id,admin.id,Date.now());}
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),one=headers(user.id),newSession=headers(user.id),otherHeaders=headers(other.id);
    const discover=async()=>{const result=await app.inject({method:'POST',url:'/api/mcp-connections/first/tools',headers:one,payload:{}});assert.equal(result.statusCode,200);return result.json().tools[0].reviewHash;};
    const invoke=(id,h,reviewHash)=>approvedCall(app,`/api/mcp-connections/${id}/call`,h,{name:'fixture',arguments:{},reviewHash});
    let review=await discover();
    assert.equal((await invoke('first',newSession,review)).statusCode,409);assert.equal((await invoke('first',otherHeaders,review)).statusCode,409);assert.equal((await invoke('second',one,review)).statusCode,409);
    db.prepare('DELETE FROM mcp_grants WHERE connection_id=? AND user_id=?').run('first',user.id);db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run('first',user.id,admin.id,Date.now());
    assert.equal((await invoke('first',one,review)).statusCode,409);review=await discover();
    db.exec("UPDATE mcp_connections SET endpoint='https://other.example/mcp' WHERE id='first'; UPDATE mcp_connections SET endpoint='https://example.com/mcp' WHERE id='first';");
    assert.equal((await invoke('first',one,review)).statusCode,409);assert.equal(calls,0);
    review=await discover();assert.equal((await invoke('first',one,review)).statusCode,200);assert.equal(calls,1);
  }finally{await app.close();}
});

test('MCP endpoint changes clear credentials and grants and reject stale credential updates',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const db=openDatabase(':memory:'),app=buildApp(db);try{
    const admin=await createUser(db,'endpointadmin','admin-password-long','admin'),user=await createUser(db,'endpointuser','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),adminHeaders=headers(admin.id),userHeaders=headers(user.id),base='/api/admin/mcp-connections';
    const created=await app.inject({method:'POST',url:base,headers:adminHeaders,payload:{name:'Fixture',endpoint:'https://old.example/mcp',credential:'old-secret'}});assert.equal(created.statusCode,201);
    const id=created.json().connection.id,path=`${base}/${id}`,list=async()=>(await app.inject({method:'GET',url:base,headers:adminHeaders})).json().connections.find(item=>item.id===id);
    db.prepare('INSERT INTO mcp_grants(connection_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run(id,user.id,admin.id,Date.now());
    db.prepare('INSERT INTO mcp_tool_restrictions(connection_id) VALUES(?)').run(id);
    db.prepare('INSERT INTO mcp_user_tool_restrictions(connection_id,user_id) VALUES(?,?)').run(id,user.id);
    db.prepare('INSERT INTO mcp_approvals(token_hash,user_id,session_hash,connection_id,context_hash,expires_at) VALUES(?,?,?,?,?,?)').run('fixture-ticket',user.id,'fixture-session',id,'fixture-context',Date.now()+60000);
    const initial=await list();assert.ok(Number.isSafeInteger(initial.config_epoch));assert.equal(initial.has_credential,1);
    const grantSnapshot=(await app.inject({method:'GET',url:`${path}/grants`,headers:adminHeaders})).json();const oldGrantEpoch=grantSnapshot.accounts.find(item=>item.id===user.id).epoch;assert.equal(grantSnapshot.configEpoch,initial.config_epoch);
    const input={endpoint:'https://new.example/mcp',expectedEpoch:initial.config_epoch,acknowledgeAccessReset:true};
    assert.equal((await app.inject({method:'PUT',url:`${path}/endpoint`,headers:userHeaders,payload:input})).statusCode,403);
    for(const endpoint of ['http://example.com/mcp','https://127.0.0.1/mcp','https://example.com/mcp?token=secret'])assert.equal((await app.inject({method:'PUT',url:`${path}/endpoint`,headers:adminHeaders,payload:{...input,endpoint}})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url:`${path}/endpoint`,headers:adminHeaders,payload:{...input,acknowledgeAccessReset:false}})).statusCode,400);
    const updated=await app.inject({method:'PUT',url:`${path}/endpoint`,headers:adminHeaders,payload:input});assert.equal(updated.statusCode,200);assert.deepEqual(updated.json(),{changed:true});
    const after=await list();assert.equal(after.endpoint,'https://new.example/mcp');assert.equal(after.has_credential,0);assert.ok(after.config_epoch>initial.config_epoch);
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_grants WHERE connection_id=?').get(id).n,0);assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_approvals WHERE connection_id=?').get(id).n,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_tool_restrictions WHERE connection_id=?').get(id).n,1);assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_user_tool_restrictions WHERE connection_id=? AND user_id=?').get(id,user.id).n,1);
    const grantUrl=`${path}/grants/${user.id}`,staleGrant={granted:true,expectedConnectionEpoch:grantSnapshot.configEpoch,expectedGrantEpoch:oldGrantEpoch};
    assert.equal((await app.inject({method:'PUT',url:grantUrl,headers:adminHeaders,payload:staleGrant})).statusCode,409);assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_grants WHERE connection_id=?').get(id).n,0);
    const fresh=(await app.inject({method:'GET',url:`${path}/grants`,headers:adminHeaders})).json(),freshEpoch=fresh.accounts.find(item=>item.id===user.id).epoch;
    assert.equal((await app.inject({method:'PUT',url:grantUrl,headers:adminHeaders,payload:{granted:true,expectedConnectionEpoch:fresh.configEpoch,expectedGrantEpoch:freshEpoch}})).statusCode,200);
    assert.equal((await app.inject({method:'PUT',url:grantUrl,headers:adminHeaders,payload:{granted:false,expectedConnectionEpoch:fresh.configEpoch,expectedGrantEpoch:freshEpoch}})).statusCode,409);assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_grants WHERE connection_id=?').get(id).n,1);
    assert.equal((await app.inject({method:'PUT',url:`${path}/endpoint`,headers:adminHeaders,payload:input})).statusCode,409);
    assert.equal((await app.inject({method:'PUT',url:`${path}/credential`,headers:adminHeaders,payload:{credential:'stale-secret',expectedEpoch:initial.config_epoch}})).statusCode,409);
    assert.equal((await list()).has_credential,0);
    const unchanged=await app.inject({method:'PUT',url:`${path}/endpoint`,headers:adminHeaders,payload:{...input,expectedEpoch:after.config_epoch}});assert.deepEqual(unchanged.json(),{changed:false});
    assert.equal((await app.inject({method:'PUT',url:`${path}/credential`,headers:adminHeaders,payload:{credential:'new-secret',expectedEpoch:after.config_epoch}})).statusCode,204);
    assert.equal(decryptCredential(db.prepare('SELECT credential_ciphertext FROM mcp_connections WHERE id=?').get(id).credential_ciphertext,`mcp:${id}`),'new-secret');
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action=?").get(`mcp.endpoint:${id}`).n,1);
  }finally{await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});
