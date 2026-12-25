import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {createMcpTransport} from '../server/mcp-transport.mjs';

test('MCP calls use the HTTPS transport and stop if access is revoked during discovery',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-e2e-'));let server,app;
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY='12'.repeat(32);
  try{
    const key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=mcp.test','-addext','subjectAltName=DNS:mcp.test'],{stdio:'ignore'});
    const ca=readFileSync(cert),seen=[];let pauseList=false,releaseList,notifyList,closedSessions=0,notifyClosed;
    server=createServer({key:readFileSync(key),cert:ca},async(req,res)=>{
      if(req.method==='DELETE'){assert.equal(req.headers['mcp-session-id'],'fixture-session');closedSessions++;notifyClosed?.();res.writeHead(204);res.end();return;}
      let raw='';for await(const chunk of req)raw+=chunk;
      const message=JSON.parse(raw);seen.push({method:message.method,authorization:req.headers.authorization,session:req.headers['mcp-session-id'],servername:req.socket.servername,params:message.params});
      if(message.method==='notifications/initialized'){res.writeHead(202);res.end();return;}
      if(message.method==='tools/list'&&pauseList){notifyList();await new Promise(resolve=>{releaseList=resolve;});}
      const result=message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools:[{name:'lookup',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:'fixture result'}]};
      res.writeHead(200,{'content-type':'application/json',...(message.method==='initialize'?{'mcp-session-id':'fixture-session'}:{})});res.end(JSON.stringify({jsonrpc:'2.0',id:message.id,result}));
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const endpoint=`https://mcp.test:${server.address().port}/mcp`,db=openDatabase(':memory:');
    app=buildApp(db,{mcpTransportFactory:(url,options)=>createMcpTransport(url,options,{ca,resolveEndpoint:async value=>({url:new URL(value),address:'127.0.0.1'})})});
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),adminHeaders=headers(admin.id),userHeaders=headers(user.id);
    const created=await app.inject({method:'POST',url:'/api/admin/mcp-connections',headers:adminHeaders,payload:{name:'Fixture',endpoint,credential:'fixture-key'}});
    assert.equal(created.statusCode,201);const id=created.json().connection.id,grant=`/api/admin/mcp-connections/${id}/grants/${user.id}`,call=`/api/mcp-connections/${id}/call`;
    const grantPayload=granted=>({granted,expectedConnectionEpoch:db.prepare('SELECT epoch FROM mcp_connection_epochs WHERE connection_id=?').get(id).epoch,expectedGrantEpoch:db.prepare('SELECT COALESCE((SELECT epoch FROM mcp_grant_epochs WHERE connection_id=? AND user_id=?),0) AS epoch').get(id,user.id).epoch});
    await app.inject({method:'PUT',url:grant,headers:adminHeaders,payload:grantPayload(true)});
    const discover=`/api/mcp-connections/${id}/tools`;
    const review=(await app.inject({method:'POST',url:discover,headers:userHeaders,payload:{}})).json().tools[0];
    seen.length=0;closedSessions=0;
    const payload={name:'lookup',arguments:{query:'example'},reviewHash:review.reviewHash};
    async function approve(){const result=await app.inject({method:'POST',url:`/api/mcp-connections/${id}/approvals`,headers:userHeaders,payload:{name:payload.name,arguments:payload.arguments,reviewHash:payload.reviewHash}});assert.equal(result.statusCode,201);payload.approval=result.json().approval;}
    await approve();
    const success=await app.inject({method:'POST',url:call,headers:userHeaders,payload});
    assert.equal(success.statusCode,200);assert.equal(success.json().result.content[0].text,'fixture result');
    assert.deepEqual(seen.map(item=>item.method),['initialize','notifications/initialized','tools/list','tools/call']);
    assert.ok(seen.every(item=>item.authorization==='Bearer fixture-key'&&item.servername==='mcp.test'));
    assert.ok(seen.slice(1).every(item=>item.session==='fixture-session'));
    assert.deepEqual(seen.at(-1).params,{name:'lookup',arguments:{query:'example'}});
    assert.equal(closedSessions,1);
    pauseList=true;const waiting=new Promise(resolve=>{notifyList=resolve;});
    await approve();const pending=app.inject({method:'POST',url:call,headers:userHeaders,payload});
    await waiting;
    assert.equal((await app.inject({method:'PUT',url:grant,headers:adminHeaders,payload:grantPayload(false)})).statusCode,200);
    const firstCleanup=new Promise(resolve=>{notifyClosed=resolve;});
    releaseList();
    assert.equal((await pending).statusCode,404);
    await firstCleanup;
    assert.equal(seen.filter(item=>item.method==='tools/call').length,1);
    await app.inject({method:'PUT',url:grant,headers:adminHeaders,payload:grantPayload(true)});
    pauseList=false;payload.reviewHash=(await app.inject({method:'POST',url:discover,headers:userHeaders,payload:{}})).json().tools[0].reviewHash;pauseList=true;
    await approve();const waitingAgain=new Promise(resolve=>{notifyList=resolve;});
    const pendingAgain=app.inject({method:'POST',url:call,headers:userHeaders,payload});
    await waitingAgain;
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/mcp-connections/${id}/credential`,headers:adminHeaders,payload:{credential:'replacement-key',expectedEpoch:db.prepare('SELECT epoch FROM mcp_connection_epochs WHERE connection_id=?').get(id).epoch}})).statusCode,204);
    const cleanupFinished=new Promise(resolve=>{notifyClosed=resolve;});
    releaseList();
    assert.equal((await pendingAgain).statusCode,404);
    await cleanupFinished;
    assert.equal(seen.filter(item=>item.method==='tools/call').length,1);
    assert.equal(closedSessions,4);
  }finally{
    if(app)await app.close();
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    rmSync(dir,{recursive:true,force:true});if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;
  }
});
