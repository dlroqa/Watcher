import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

const tools=['safe','other','blocked'].map(name=>({name,inputSchema:{type:'object'}}));
function factory(onCall=async()=>({content:[{type:'text',text:'fixture'}]})){
  return ()=>({request:async message=>({jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools}:await onCall()}),notify:async()=>{}});
}
async function setup(db){
  const admin=await createUser(db,'admin','admin-password-long','admin'),alice=await createUser(db,'alice','alice-password-long'),bob=await createUser(db,'bob','bob-password-long');
  db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('connection','Fixture','https://example.com/mcp');
  for(const user of [alice,bob])db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run('connection',user.id,admin.id,Date.now());
  const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'});
  return {admin,alice,bob,ah:headers(admin.id),a:headers(alice.id),b:headers(bob.id)};
}

test('per-account MCP policies intersect connection policy, preserve other accounts and survive regrant',async()=>{
  let calls=0;const db=openDatabase(':memory:'),app=buildApp(db,{mcpTransportFactory:factory(async()=>{calls++;return {content:[{type:'text',text:'fixture'}]};})});
  try{
    const {alice,bob,ah,a,b}=await setup(db),base='/api/mcp-connections/connection',global='/api/admin/mcp-connections/connection/tool-policy',policy=`/api/admin/mcp-connections/connection/grants/${alice.id}/tool-policy`;
    const globalState=(await app.inject({method:'GET',url:global,headers:ah})).json();
    assert.equal((await app.inject({method:'PUT',url:global,headers:ah,payload:{restricted:true,names:['safe','other'],expectedEpoch:globalState.epoch}})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:policy})).statusCode,401);assert.equal((await app.inject({method:'GET',url:policy,headers:a})).statusCode,403);
    const state=(await app.inject({method:'GET',url:policy,headers:ah})).json();assert.deepEqual({restricted:state.restricted,names:state.names},{restricted:false,names:[]});
    const discover=async headers=>(await app.inject({method:'POST',url:`${base}/tools`,headers,payload:{}})).json().tools;
    const aliceOld=await discover(a),bobOld=await discover(b);assert.deepEqual(aliceOld.map(t=>t.name),['safe','other']);assert.deepEqual(bobOld.map(t=>t.name),['safe','other']);
    const details=tool=>({name:tool.name,arguments:{},reviewHash:tool.reviewHash});
    const aliceTicket=(await app.inject({method:'POST',url:`${base}/approvals`,headers:a,payload:details(aliceOld[0])})).json().approval;
    const bobTicket=(await app.inject({method:'POST',url:`${base}/approvals`,headers:b,payload:details(bobOld[1])})).json().approval;
    for(const payload of [{restricted:true,names:['bad name'],expectedEpoch:state.epoch},{restricted:false,names:['safe'],expectedEpoch:state.epoch},{restricted:true,names:['safe','safe'],expectedEpoch:state.epoch},{restricted:true,names:[],expectedEpoch:-1}])assert.equal((await app.inject({method:'PUT',url:policy,headers:ah,payload})).statusCode,400);
    const saved=await app.inject({method:'PUT',url:policy,headers:ah,payload:{restricted:true,names:['safe','blocked'],expectedEpoch:state.epoch}});assert.equal(saved.statusCode,200);assert.ok(saved.json().epoch>state.epoch);
    assert.equal((await app.inject({method:'PUT',url:policy,headers:ah,payload:{restricted:false,names:[],expectedEpoch:state.epoch}})).statusCode,409);
    assert.equal((await app.inject({method:'POST',url:`${base}/call`,headers:a,payload:{...details(aliceOld[0]),approval:aliceTicket}})).statusCode,409);
    assert.equal((await app.inject({method:'POST',url:`${base}/call`,headers:b,payload:{...details(bobOld[1]),approval:bobTicket}})).statusCode,200);assert.equal(calls,1);
    assert.deepEqual((await discover(a)).map(t=>t.name),['safe']);assert.deepEqual((await discover(b)).map(t=>t.name),['safe','other']);
    assert.equal((await app.inject({method:'POST',url:`${base}/approvals`,headers:a,payload:details(aliceOld[1])})).statusCode,404);
    const unchanged=await app.inject({method:'PUT',url:policy,headers:ah,payload:{restricted:true,names:['blocked','safe'],expectedEpoch:saved.json().epoch}});assert.equal(unchanged.json().epoch,saved.json().epoch);
    const grant=`/api/admin/mcp-connections/connection/grants/${alice.id}`;
    const grantPayload=granted=>({granted,expectedConnectionEpoch:db.prepare('SELECT epoch FROM mcp_connection_epochs WHERE connection_id=?').get('connection').epoch,expectedGrantEpoch:db.prepare('SELECT COALESCE((SELECT epoch FROM mcp_grant_epochs WHERE connection_id=? AND user_id=?),0) AS epoch').get('connection',alice.id).epoch});
    assert.equal((await app.inject({method:'PUT',url:grant,headers:ah,payload:grantPayload(false)})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:policy,headers:ah})).statusCode,404);
    assert.equal((await app.inject({method:'PUT',url:grant,headers:ah,payload:grantPayload(true)})).statusCode,200);
    const restored=(await app.inject({method:'GET',url:policy,headers:ah})).json();assert.equal(restored.restricted,true);assert.deepEqual(restored.names,['blocked','safe']);assert.deepEqual((await discover(a)).map(t=>t.name),['safe']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_user_tool_restrictions WHERE user_id=?').get(bob.id).n,0);
  }finally{await app.close();}
});

test('changing and restoring an account tool policy invalidates its active call',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-user-policy-')),path=join(dir,'db.sqlite');let started,release;
  const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const db=openDatabase(path),other=openDatabase(path),app=buildApp(db,{mcpTransportFactory:factory(async()=>{started();await gate;return {content:[{type:'text',text:'private stale result'}]};})});
  try{
    const {alice,a}=await setup(db),base='/api/mcp-connections/connection',discovery=await app.inject({method:'POST',url:`${base}/tools`,headers:a,payload:{}});
    const details={name:'safe',arguments:{},reviewHash:discovery.json().tools[0].reviewHash},approval=await app.inject({method:'POST',url:`${base}/approvals`,headers:a,payload:details});
    const pending=app.inject({method:'POST',url:`${base}/call`,headers:a,payload:{...details,approval:approval.json().approval}});await ready;
    other.exec('BEGIN IMMEDIATE');other.prepare('INSERT INTO mcp_user_tool_restrictions VALUES(?,?)').run('connection',alice.id);other.prepare('DELETE FROM mcp_user_tool_restrictions WHERE connection_id=? AND user_id=?').run('connection',alice.id);other.exec('COMMIT');
    release();const response=await pending;assert.equal(response.statusCode,409);assert.doesNotMatch(response.body,/private stale result/);assert.match(response.body,/remote outcome may be unknown/);
  }finally{release?.();await app.close();other.close();rmSync(dir,{recursive:true,force:true});}
});
