import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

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
