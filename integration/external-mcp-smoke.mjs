import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

// Public documentation server; discovery only. No user data, credentials or tool calls.
const endpoint='https://docs.mcp.cloudflare.com/mcp';
const db=openDatabase(':memory:'),app=buildApp(db);
try{
  const admin=await createUser(db,'smokeadmin','synthetic-test-password','admin');
  const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
  const created=await app.inject({method:'POST',url:'/api/admin/mcp-connections',headers,payload:{name:'Public documentation',endpoint}});
  assert.equal(created.statusCode,201);
  const id=created.json().connection.id;
  const checked=await app.inject({method:'POST',url:`/api/admin/mcp-connections/${id}/check`,headers,payload:{}});
  assert.equal(checked.statusCode,200,`Discovery returned HTTP ${checked.statusCode}`);
  assert.ok(checked.json().tools.length>0,'The external server returned no tools');
  console.log(`External MCP discovery succeeded; ${checked.json().tools.length} tool(s) advertised.`);
}finally{await app.close();}
