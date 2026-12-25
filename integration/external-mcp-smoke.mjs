import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

// Public documentation server. A fixed read-only search uses no credentials or user data.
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
  const user=await createUser(db,'smokeuser','synthetic-test-password');
  const userHeaders={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
  const access=await app.inject({method:'GET',url:`/api/admin/mcp-connections/${id}/grants`,headers});assert.equal(access.statusCode,200);
  const snapshot=access.json(),account=snapshot.accounts.find(item=>item.id===user.id);assert.ok(account);
  const grant=await app.inject({method:'PUT',url:`/api/admin/mcp-connections/${id}/grants/${user.id}`,headers,payload:{granted:true,expectedConnectionEpoch:snapshot.configEpoch,expectedGrantEpoch:account.epoch}});
  assert.equal(grant.statusCode,200);
  const discovery=await app.inject({method:'POST',url:`/api/mcp-connections/${id}/tools`,headers:userHeaders,payload:{}});
  assert.equal(discovery.statusCode,200,`User discovery returned HTTP ${discovery.statusCode}`);
  const tool=discovery.json().tools.find(item=>item.name==='search_cloudflare_documentation');
  assert.ok(tool,'Documentation search tool unavailable');
  const details={name:tool.name,arguments:{query:'Cloudflare Workers documentation'},reviewHash:tool.reviewHash};
  const approved=await app.inject({method:'POST',url:`/api/mcp-connections/${id}/approvals`,headers:userHeaders,payload:details});assert.equal(approved.statusCode,201);
  const called=await app.inject({method:'POST',url:`/api/mcp-connections/${id}/call`,headers:userHeaders,payload:{...details,approval:approved.json().approval}});
  assert.equal(called.statusCode,200,`Tool call returned HTTP ${called.statusCode}: ${called.json().error||'unknown error'}`);
  const result=called.json().result;
  assert.notEqual(result.isError,true,'External documentation search returned an error');
  assert.ok(result.content.some(item=>item.type==='text'&&item.text?.trim()),'External search returned no text');
  console.log('External read-only MCP tool call succeeded.');
}finally{await app.close();}
