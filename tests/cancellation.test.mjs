import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {PassThrough} from 'node:stream';
import {Readable} from 'node:stream';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {encryptCredential} from '../server/secrets.mjs';
import {buildApp} from '../server/index.mjs';

test('disconnecting a streaming client cancels the provider request',async()=>{
  process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const db=openDatabase(':memory:');let upstream,resolveAbort;
  const aborted=new Promise(resolve=>{resolveAbort=resolve;});
  const app=buildApp(db,{providerStream:async(_endpoint,{signal})=>{
    upstream=new PassThrough();
    signal.addEventListener('abort',()=>{upstream.destroy();resolveAbort();},{once:true});
    setImmediate(()=>upstream.write('data: first\n\n'));
    return upstream;
  }});
  try {
    const user=await createUser(db,'testuser','test-password-long');
    const cookie=`watcher_session=${issueSession(db,user.id)}`;
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Provider','https://example.com/chat',encryptCredential('key','provider'));
    db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','example');
    await app.listen({host:'127.0.0.1',port:0});
    const body=JSON.stringify({model:'model',messages:[{role:'user',content:'hello'}]});
    await new Promise((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port:app.server.address().port,path:'/api/chat/completions',method:'POST',headers:{cookie,'content-type':'application/json','x-watcher-request':'1','content-length':Buffer.byteLength(body)}},response=>{
        assert.equal(response.statusCode,200);
        response.once('data',()=>{response.destroy();resolve();});
        response.on('error',()=>{});
      });
      req.on('error',reject);req.end(body);
    });
    await Promise.race([aborted,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Provider was not cancelled')),3000))]);
    assert.equal(upstream.destroyed,true);
  } finally {app.server.closeAllConnections();await app.close();delete process.env.WATCHER_SECRET_KEY;}
});

test('a chat request does not release a response after a fast model or provider disable and restore',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');let onStarted,release,gate;
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>{onStarted();await gate;return Readable.from(['data: {"choices":[{"delta":{"content":"stale"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const user=await createUser(db,'user','user-password-long');
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Provider','https://example.com/chat',encryptCredential('key','provider'));
    db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','example');
    const headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    for(const mutation of ["UPDATE models SET enabled=0 WHERE id='model'; UPDATE models SET enabled=1 WHERE id='model';","UPDATE providers SET enabled=0 WHERE id='provider'; UPDATE providers SET enabled=1 WHERE id='provider';"]){
      const started=new Promise(resolve=>{onStarted=resolve;});gate=new Promise(resolve=>{release=resolve;});
      const pending=app.inject({method:'POST',url:'/api/chat/completions',headers,payload:{model:'model',messages:[{role:'user',content:'synthetic'}]}});await started;db.exec(mutation);release();
      const response=await pending;assert.notEqual(response.statusCode,200);assert.doesNotMatch(response.body,/stale/);
    }
  }finally{release?.();await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});

test('disconnecting an MCP client cancels the outbound request and releases its slot',async()=>{
  const db=openDatabase(':memory:');let onStarted,onAborted,onClosed;
  const started=new Promise(resolve=>{onStarted=resolve;}),aborted=new Promise(resolve=>{onAborted=resolve;}),closed=new Promise(resolve=>{onClosed=resolve;});
  const mcpTransportFactory=()=>({request:async(_message,{signal})=>{onStarted();return await new Promise((resolve,reject)=>{if(signal.aborted){onAborted();reject(signal.reason);}else signal.addEventListener('abort',()=>{onAborted();reject(signal.reason);},{once:true});});},notify:async()=>{},close:async()=>{onClosed();}});
  const app=buildApp(db,{mcpTransportFactory});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('mcp','Fixture','https://example.com/mcp');
    db.prepare('INSERT INTO mcp_grants(connection_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run('mcp',user.id,admin.id,Date.now());
    const cookie=`watcher_session=${issueSession(db,user.id)}`;await app.listen({host:'127.0.0.1',port:0});
    const body='{}';
    const req=request({host:'127.0.0.1',port:app.server.address().port,path:'/api/mcp-connections/mcp/tools',method:'POST',headers:{cookie,'content-type':'application/json','x-watcher-request':'1','content-length':Buffer.byteLength(body)}});
    req.on('error',()=>{});req.end(body);await started;req.destroy();
    await Promise.race([aborted,new Promise((_,reject)=>setTimeout(()=>reject(new Error('MCP transport was not cancelled')),3000))]);
    await closed;
    // Cleanup occurs immediately after transport.close; allow its continuation to run.
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_leases').get().n,0);
  }finally{app.server.closeAllConnections();await app.close();}
});

test('revoking a session or suspending an account stops an active chat stream',async()=>{
  for(const mode of ['logout-all','suspend']){
    const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
    const db=openDatabase(':memory:');let upstream,onAbort;
    const aborted=new Promise(resolve=>{onAbort=resolve;});
    const app=buildApp(db,{providerStream:async(_endpoint,{signal})=>{
      upstream=new PassThrough();signal.addEventListener('abort',()=>{upstream.destroy();onAbort();},{once:true});
      setImmediate(()=>upstream.write('data: partial\n\n'));return upstream;
    }});
    try{
      const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
      const session=issueSession(db,user.id),otherSession=issueSession(db,user.id),adminSession=issueSession(db,admin.id);
      db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Provider','https://example.com/chat',encryptCredential('key','provider'));
      db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','example');
      await app.listen({host:'127.0.0.1',port:0});
      const response=await fetch(`http://127.0.0.1:${app.server.address().port}/api/chat/completions`,{method:'POST',headers:{cookie:`watcher_session=${session}`,'content-type':'application/json','x-watcher-request':'1'},body:JSON.stringify({model:'model',messages:[{role:'user',content:'hello'}]})});
      assert.equal(response.status,200);const reader=response.body.getReader();await reader.read();
      const action=mode==='logout-all'?{method:'POST',url:'/api/auth/logout-all',headers:{cookie:`watcher_session=${otherSession}`,'x-watcher-request':'1'}}:{method:'PATCH',url:`/api/admin/users/${user.id}`,headers:{cookie:`watcher_session=${adminSession}`,'x-watcher-request':'1'},payload:{suspended:true}};
      assert.ok([200,204].includes((await app.inject(action)).statusCode));
      await Promise.race([aborted,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Revoked stream was not cancelled')),4000))]);
      assert.equal(upstream.destroyed,true);await reader.cancel().catch(()=>{});
    }finally{app.server.closeAllConnections();await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
  }
});

test('revoking MCP access stops an active remote tool call', {timeout:30000}, async()=>{
  for(const mode of ['session','grant','credential','endpoint']){
    const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
    const db=openDatabase(':memory:');let onStarted,onAborted,onClosed;
    const started=new Promise(resolve=>{onStarted=resolve;}),aborted=new Promise(resolve=>{onAborted=resolve;});
    const tool={name:'demo',inputSchema:{type:'object'}};
    const mcpTransportFactory=()=>({request:async(message,{signal})=>{
      if(message.method==='tools/call'){
        onStarted();return await new Promise((resolve,reject)=>{
          if(signal.aborted){onAborted();reject(signal.reason);}
          else signal.addEventListener('abort',()=>{onAborted();reject(signal.reason);},{once:true});
        });
      }
      const result=message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:{tools:[tool]};
      return {jsonrpc:'2.0',id:message.id,result};
    },notify:async()=>{},close:async()=>onClosed?.()});
    const app=buildApp(db,{mcpTransportFactory});
    try{
      const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
      const session=issueSession(db,user.id),otherSession=issueSession(db,user.id),adminSession=issueSession(db,admin.id);
      db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('mcp','Fixture','https://example.com/mcp');
      db.prepare('INSERT INTO mcp_grants(connection_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run('mcp',user.id,admin.id,Date.now());
      await app.listen({host:'127.0.0.1',port:0});
      const reviewed=await app.inject({method:'POST',url:'/api/mcp-connections/mcp/tools',headers:{cookie:`watcher_session=${session}`,'x-watcher-request':'1'},payload:{}});
      assert.equal(reviewed.statusCode,200);const reviewHash=reviewed.json().tools[0].reviewHash,closed=new Promise(resolve=>{onClosed=resolve;});
      const details={name:'demo',arguments:{},reviewHash},approval=await app.inject({method:'POST',url:'/api/mcp-connections/mcp/approvals',headers:{cookie:`watcher_session=${session}`,'x-watcher-request':'1'},payload:details});assert.equal(approval.statusCode,201);
      const body=JSON.stringify({...details,approval:approval.json().approval});
      const req=request({host:'127.0.0.1',port:app.server.address().port,path:'/api/mcp-connections/mcp/call',method:'POST',headers:{cookie:`watcher_session=${session}`,'content-type':'application/json','x-watcher-request':'1','content-length':Buffer.byteLength(body)}},response=>response.resume());
      req.on('error',()=>{});req.end(body);await started;
      const headers={cookie:`watcher_session=${adminSession}`,'x-watcher-request':'1'};
      const action=mode==='session'?{method:'POST',url:'/api/auth/logout-all',headers:{cookie:`watcher_session=${otherSession}`,'x-watcher-request':'1'}}:mode==='grant'?{method:'PUT',url:`/api/admin/mcp-connections/mcp/grants/${user.id}`,headers,payload:{granted:false,expectedConnectionEpoch:db.prepare('SELECT epoch FROM mcp_connection_epochs WHERE connection_id=?').get('mcp').epoch,expectedGrantEpoch:db.prepare('SELECT epoch FROM mcp_grant_epochs WHERE connection_id=? AND user_id=?').get('mcp',user.id).epoch}}:mode==='credential'?{method:'PUT',url:'/api/admin/mcp-connections/mcp/credential',headers,payload:{credential:'changed',expectedEpoch:db.prepare('SELECT epoch FROM mcp_connection_epochs WHERE connection_id=?').get('mcp').epoch}}:{method:'PUT',url:'/api/admin/mcp-connections/mcp/endpoint',headers,payload:{endpoint:'https://new.example/mcp',expectedEpoch:db.prepare('SELECT epoch FROM mcp_connection_epochs WHERE connection_id=?').get('mcp').epoch,acknowledgeAccessReset:true}};
      assert.ok([200,204].includes((await app.inject(action)).statusCode));
      await Promise.race([aborted,new Promise((_,reject)=>setTimeout(()=>reject(new Error(`${mode} did not cancel the MCP call`)),4000))]);
      await closed;await new Promise(resolve=>setImmediate(resolve));
      assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_leases').get().n,0);
    }finally{app.server.closeAllConnections();await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
  }
});

test('disabling a model or provider or replacing its credential stops an active chat', {timeout:30000}, async()=>{
  for(const mode of ['model','provider','credential']){
    const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
    const db=openDatabase(':memory:');let upstream,onAbort;
    const aborted=new Promise(resolve=>{onAbort=resolve;});
    const app=buildApp(db,{providerStream:async(_endpoint,{signal})=>{
      upstream=new PassThrough();signal.addEventListener('abort',()=>{upstream.destroy();onAbort();},{once:true});
      setImmediate(()=>upstream.write('data: partial\n\n'));return upstream;
    }});
    try{
      const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
      const session=issueSession(db,user.id),adminSession=issueSession(db,admin.id);
      db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Provider','https://example.com/chat',encryptCredential('key','provider'));
      db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','example');
      await app.listen({host:'127.0.0.1',port:0});
      const response=await fetch(`http://127.0.0.1:${app.server.address().port}/api/chat/completions`,{method:'POST',headers:{cookie:`watcher_session=${session}`,'content-type':'application/json','x-watcher-request':'1'},body:JSON.stringify({model:'model',messages:[{role:'user',content:'hello'}]})});
      assert.equal(response.status,200);const reader=response.body.getReader();await reader.read();
      const headers={cookie:`watcher_session=${adminSession}`,'x-watcher-request':'1'};
      const action=mode==='credential'?{method:'PUT',url:'/api/admin/providers/provider/credential',headers,payload:{credential:'new-key'}}:{method:'PATCH',url:mode==='model'?'/api/admin/providers/provider/models/model':'/api/admin/providers/provider',headers,payload:{enabled:false}};
      assert.ok([200,204].includes((await app.inject(action)).statusCode));
      await Promise.race([aborted,new Promise((_,reject)=>setTimeout(()=>reject(new Error(`${mode} did not stop the chat`)),4000))]);
      assert.equal(upstream.destroyed,true);await reader.cancel().catch(()=>{});
    }finally{app.server.closeAllConnections();await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
  }
});
