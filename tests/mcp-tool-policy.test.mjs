import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

const tools=[{name:'safe',description:'Synthetic safe',inputSchema:{type:'object'}},{name:'other',description:'Synthetic other',inputSchema:{type:'object'}}];
function transport(onCall=async()=>({content:[{type:'text',text:'fixture'}]})){
  return ()=>({request:async message=>({jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools}:await onCall()}),notify:async()=>{}});
}
async function setup(db){
  const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
  db.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('connection','Fixture','https://example.com/mcp');
  db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?)').run('connection',user.id,admin.id,Date.now());
  const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'});
  return {ah:headers(admin.id),uh:headers(user.id)};
}

test('MCP tool policy preserves default access and enforces selected tools and fresh approvals',async()=>{
  let calls=0;const db=openDatabase(':memory:'),app=buildApp(db,{mcpTransportFactory:transport(async()=>{calls++;return {content:[{type:'text',text:'fixture'}]};})});
  try{
    const {ah,uh}=await setup(db),policy='/api/admin/mcp-connections/connection/tool-policy',base='/api/mcp-connections/connection';
    assert.equal((await app.inject({method:'GET',url:policy})).statusCode,401);assert.equal((await app.inject({method:'GET',url:policy,headers:uh})).statusCode,403);
    let state=(await app.inject({method:'GET',url:policy,headers:ah})).json();assert.deepEqual({restricted:state.restricted,names:state.names},{restricted:false,names:[]});
    const discover=()=>app.inject({method:'POST',url:`${base}/tools`,headers:uh,payload:{}});
    let listed=(await discover()).json().tools;assert.deepEqual(listed.map(t=>t.name),['safe','other']);
    const old={name:'other',arguments:{},reviewHash:listed.find(t=>t.name==='other').reviewHash};
    const ticket=(await app.inject({method:'POST',url:`${base}/approvals`,headers:uh,payload:old})).json().approval;
    for(const payload of [{restricted:true,names:['bad name'],expectedEpoch:state.epoch},{restricted:false,names:['safe'],expectedEpoch:state.epoch},{restricted:true,names:['safe','safe'],expectedEpoch:state.epoch},{restricted:true,names:Array.from({length:101},(_,i)=>`tool_${i}`),expectedEpoch:state.epoch},{restricted:true,names:[],expectedEpoch:-1}])assert.equal((await app.inject({method:'PUT',url:policy,headers:ah,payload})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url:policy,headers:uh,payload:{restricted:true,names:['safe'],expectedEpoch:state.epoch}})).statusCode,403);
    const changed=await app.inject({method:'PUT',url:policy,headers:ah,payload:{restricted:true,names:['safe'],expectedEpoch:state.epoch}});assert.equal(changed.statusCode,200);const restricted=changed.json();assert.ok(restricted.epoch>state.epoch);
    assert.equal(db.prepare('SELECT count(*) AS n FROM mcp_approvals').get().n,0);
    assert.equal((await app.inject({method:'PUT',url:policy,headers:ah,payload:{restricted:false,names:[],expectedEpoch:state.epoch}})).statusCode,409);
    assert.equal((await app.inject({method:'POST',url:`${base}/approvals`,headers:uh,payload:old})).statusCode,404);
    assert.equal((await app.inject({method:'POST',url:`${base}/call`,headers:uh,payload:{...old,approval:ticket}})).statusCode,404);assert.equal(calls,0);
    listed=(await discover()).json().tools;assert.deepEqual(listed.map(t=>t.name),['safe']);
    const safe={name:'safe',arguments:{},reviewHash:listed[0].reviewHash},approval=await app.inject({method:'POST',url:`${base}/approvals`,headers:uh,payload:safe});assert.equal(approval.statusCode,201);
    assert.equal((await app.inject({method:'POST',url:`${base}/call`,headers:uh,payload:{...safe,approval:approval.json().approval}})).statusCode,200);assert.equal(calls,1);
    const unchanged=await app.inject({method:'PUT',url:policy,headers:ah,payload:{restricted:true,names:['safe'],expectedEpoch:restricted.epoch}});assert.equal(unchanged.json().epoch,restricted.epoch);
    const none=await app.inject({method:'PUT',url:policy,headers:ah,payload:{restricted:true,names:[],expectedEpoch:restricted.epoch}});assert.equal(none.statusCode,200);assert.deepEqual((await discover()).json().tools,[]);
    const open=await app.inject({method:'PUT',url:policy,headers:ah,payload:{restricted:false,names:[],expectedEpoch:none.json().epoch}});assert.equal(open.statusCode,200);assert.deepEqual((await discover()).json().tools.map(t=>t.name),['safe','other']);
  }finally{await app.close();}
});

test('restored MCP tool policy cannot authorize a previously started call',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-policy-')),path=join(dir,'db.sqlite');let started,release;
  const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const db=openDatabase(path),other=openDatabase(path),app=buildApp(db,{mcpTransportFactory:transport(async()=>{started();await gate;return {content:[{type:'text',text:'stale fixture'}]};})});
  try{
    const {uh}=await setup(db),base='/api/mcp-connections/connection',listed=await app.inject({method:'POST',url:`${base}/tools`,headers:uh,payload:{}});
    const details={name:'safe',arguments:{},reviewHash:listed.json().tools[0].reviewHash},approved=await app.inject({method:'POST',url:`${base}/approvals`,headers:uh,payload:details});
    const pending=app.inject({method:'POST',url:`${base}/call`,headers:uh,payload:{...details,approval:approved.json().approval}});await ready;
    other.exec("BEGIN IMMEDIATE; INSERT INTO mcp_tool_restrictions VALUES('connection'); DELETE FROM mcp_tool_restrictions WHERE connection_id='connection'; COMMIT;");
    release();const response=await pending;assert.equal(response.statusCode,409);assert.doesNotMatch(response.body,/stale fixture/);assert.match(response.body,/remote outcome may be unknown/);
  }finally{release?.();await app.close();other.close();rmSync(dir,{recursive:true,force:true});}
});
