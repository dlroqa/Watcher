import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession,revokeSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

test('MCP approvals bind arguments and security state, expire and cannot be replayed',async()=>{
  let calls=0;const tool={name:'fixture',description:'Synthetic',inputSchema:{type:'object'}};
  const factory=()=>({request:async message=>{if(message.method==='tools/call')calls++;return {jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools:[tool]}:{content:[{type:'text',text:'ok'}]}};},notify:async()=>{}});
  const db=openDatabase(':memory:'),app=buildApp(db,{mcpTransportFactory:factory});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),other=await createUser(db,'other','other-password-long');
    for(const id of ['first','second']){db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run(id,id,'https://example.com/mcp');for(const actor of [user,other])db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run(id,actor.id,admin.id,Date.now());}
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),one=headers(user.id),secondSession=headers(user.id),otherHeaders=headers(other.id);
    const discovery=await app.inject({method:'POST',url:'/api/mcp-connections/first/tools',headers:one,payload:{}});assert.equal(discovery.statusCode,200);
    const details={name:'fixture',arguments:{private:'private-argument'},reviewHash:discovery.json().tools[0].reviewHash};
    const approve=async()=>{const response=await app.inject({method:'POST',url:'/api/mcp-connections/first/approvals',headers:one,payload:details});assert.equal(response.statusCode,201);return response.json().approval;};
    const invoke=(approval,headers=one,id='first',payload=details)=>app.inject({method:'POST',url:`/api/mcp-connections/${id}/call`,headers,payload:{...payload,approval}});
    assert.equal((await app.inject({method:'POST',url:'/api/mcp-connections/first/call',headers:one,payload:details})).statusCode,400);
    let ticket=await approve();const stored=JSON.stringify(db.prepare('SELECT * FROM mcp_approvals').all());assert.doesNotMatch(stored,/private-argument/);assert.equal(stored.includes(ticket),false);
    assert.equal((await invoke(ticket,secondSession)).statusCode,409);assert.equal((await invoke(ticket,otherHeaders)).statusCode,409);assert.equal((await invoke(ticket,one,'second')).statusCode,409);
    assert.equal((await invoke(ticket,one,'first',{...details,arguments:{private:'changed'}})).statusCode,409);
    assert.equal((await invoke(ticket)).statusCode,409);
    ticket=await approve();const concurrent=await Promise.all([invoke(ticket),invoke(ticket)]);assert.deepEqual(concurrent.map(response=>response.statusCode).sort(),[200,409]);assert.equal(calls,1);
    ticket=await approve();db.prepare('DELETE FROM mcp_grants WHERE connection_id=? AND user_id=?').run('first',user.id);db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run('first',user.id,admin.id,Date.now());
    assert.equal((await invoke(ticket)).statusCode,409);assert.equal(calls,1);
    ticket=await approve();db.prepare('UPDATE mcp_approvals SET expires_at=0').run();assert.equal((await invoke(ticket)).statusCode,409);assert.equal(calls,1);
    for(let i=0;i<10;i++)await approve();
    assert.equal((await app.inject({method:'POST',url:'/api/mcp-connections/first/approvals',headers:one,payload:details})).statusCode,429);
  }finally{await app.close();}
});


test('revocation promptly removes only affected pending MCP approvals',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),other=await createUser(db,'other','other-password-long');
    for(const id of ['first','second']){db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run(id,id,'https://example.com/mcp');for(const actor of [user,other])db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run(id,actor.id,admin.id,Date.now());}
    const token1=issueSession(db,user.id),token2=issueSession(db,user.id),token3=issueSession(db,other.id),payload={name:'fixture',arguments:{},reviewHash:'0'.repeat(64)};
    const approve=async(id,token)=>{const response=await app.inject({method:'POST',url:`/api/mcp-connections/${id}/approvals`,headers:{cookie:`watcher_session=${token}`,'x-watcher-request':'1'},payload});assert.equal(response.statusCode,201);};
    await approve('first',token1);await approve('first',token2);await approve('second',token1);await approve('first',token3);
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_approvals').get().n,4);
    revokeSession(db,token1);assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_approvals').get().n,2);
    await approve('second',token2);db.prepare('DELETE FROM mcp_grants WHERE connection_id=? AND user_id=?').run('first',user.id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_approvals').get().n,2);
    db.prepare('UPDATE mcp_connections SET endpoint=? WHERE id=?').run('https://other.example/mcp','first');
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_approvals').get().n,1);
    db.prepare('UPDATE mcp_connections SET name=? WHERE id=?').run('renamed','second');assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_approvals').get().n,1);
    db.prepare('UPDATE mcp_connections SET credential_ciphertext=? WHERE id=?').run('changed','second');assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_approvals').get().n,0);
  }finally{await app.close();}
});


test('async tool schemas cannot bypass argument validation or invoke the remote tool',async()=>{
  let calls=0;const tool={name:'fixture',description:'Synthetic',inputSchema:{$async:true,type:'object',properties:{value:{type:'string'}},required:['value']}};
  const factory=()=>({request:async message=>{if(message.method==='tools/call')calls++;return {jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools:[tool]}:{content:[{type:'text',text:'unexpected'}]}};},notify:async()=>{}});
  const db=openDatabase(':memory:'),app=buildApp(db,{mcpTransportFactory:factory});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('fixture','Fixture','https://example.com/mcp');
    db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run('fixture',user.id,admin.id,Date.now());
    const headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    const discovery=await app.inject({method:'POST',url:'/api/mcp-connections/fixture/tools',headers,payload:{}});assert.equal(discovery.statusCode,200);
    for(const value of ['valid',42]){
      const details={name:'fixture',arguments:{value},reviewHash:discovery.json().tools[0].reviewHash};
      const approval=await app.inject({method:'POST',url:'/api/mcp-connections/fixture/approvals',headers,payload:details});assert.equal(approval.statusCode,201);
      const response=await app.inject({method:'POST',url:'/api/mcp-connections/fixture/call',headers,payload:{...details,approval:approval.json().approval}});
      assert.equal(response.statusCode,422);assert.match(response.json().error,/cannot be safely validated/);
    }
    assert.equal(calls,0);
  }finally{await app.close();}
});

test('malformed MCP descriptions cannot produce a review or reach a tool call',async()=>{
  let calls=0;const factory=()=>({request:async message=>{if(message.method==='tools/call')calls++;return {jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools:[{name:'fixture',description:{private:'private fixture'},inputSchema:{type:'object'}}]}:{content:[]}};},notify:async()=>{}});
  const db=openDatabase(':memory:'),app=buildApp(db,{mcpTransportFactory:factory});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('fixture','Fixture','https://example.com/mcp');db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run('fixture',user.id,admin.id,Date.now());
    const headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    const response=await app.inject({method:'POST',url:'/api/mcp-connections/fixture/tools',headers,payload:{}});
    assert.equal(response.statusCode,502);assert.doesNotMatch(response.body,/private fixture/);assert.equal(calls,0);
  }finally{await app.close();}
});

test('MCP output schemas are reviewed, bound and validated after successful calls',async()=>{
  let calls=0,result={content:[{type:'text',text:'ok'}],structuredContent:{count:2}};
  const tool={name:'fixture',description:'Synthetic',inputSchema:{type:'object'},outputSchema:{type:'object',properties:{count:{type:'integer'}},required:['count'],additionalProperties:false}};
  const factory=()=>({request:async message=>{if(message.method==='tools/call')calls++;return {jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools:[tool]}:result};},notify:async()=>{}});
  const db=openDatabase(':memory:'),app=buildApp(db,{mcpTransportFactory:factory});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('fixture','Fixture','https://example.com/mcp');db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run('fixture',user.id,admin.id,Date.now());
    const headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    const discover=async()=>{const response=await app.inject({method:'POST',url:'/api/mcp-connections/fixture/tools',headers,payload:{}});assert.equal(response.statusCode,200);return response.json().tools[0];};
    const approve=async review=>{const details={name:'fixture',arguments:{},reviewHash:review.reviewHash};const response=await app.inject({method:'POST',url:'/api/mcp-connections/fixture/approvals',headers,payload:details});assert.equal(response.statusCode,201);return {...details,approval:response.json().approval};};
    const invoke=payload=>app.inject({method:'POST',url:'/api/mcp-connections/fixture/call',headers,payload});
    const original=await discover();assert.deepEqual(original.outputSchema,tool.outputSchema);const stale=await approve(original);
    tool.outputSchema={...tool.outputSchema,description:'Changed declaration'};assert.equal((await invoke(stale)).statusCode,409);assert.equal(calls,0);
    const review=await discover();let response=await invoke(await approve(review));assert.equal(response.statusCode,200);assert.deepEqual(response.json().result.structuredContent,{count:2});
    result={content:[{type:'text',text:'private bad result'}],structuredContent:{count:'wrong'}};response=await invoke(await approve(review));assert.equal(response.statusCode,502);assert.match(response.json().error,/validated|changed data/);assert.doesNotMatch(response.body,/private bad result/);
    result={content:[{type:'text',text:'missing'}]};response=await invoke(await approve(review));assert.equal(response.statusCode,502);assert.match(response.json().error,/no structured result/);
    result={isError:true,content:[{type:'text',text:'tool-reported failure'}]};response=await invoke(await approve(review));assert.equal(response.statusCode,200);assert.equal(response.json().result.isError,true);
    tool.outputSchema={type:'object',unknownConstraint:true};const unsupported=await discover();result={content:[],structuredContent:{}};response=await invoke(await approve(unsupported));assert.equal(response.statusCode,422);assert.equal(response.json().code,'mcp_output_schema_unsupported');assert.match(response.json().error,/tool was not called.*counted/);
    assert.equal(calls,4);
  }finally{await app.close();}
});
