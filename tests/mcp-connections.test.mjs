import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {decryptCredential} from '../server/secrets.mjs';
import {rotateProviderKey} from '../server/rotate-key.mjs';

test('MCP connection management is admin-only, encrypts credentials and rotates keys atomically',async()=>{
  const oldKey=randomBytes(32).toString('hex'),newKey=randomBytes(32).toString('hex'),previous=process.env.WATCHER_SECRET_KEY;
  process.env.WATCHER_SECRET_KEY=oldKey;
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'});
    const adminHeaders=headers(admin.id),userHeaders=headers(user.id),url='/api/admin/mcp-connections';
    assert.equal((await app.inject({method:'GET',url})).statusCode,401);
    assert.equal((await app.inject({method:'POST',url,headers:userHeaders,payload:{name:'No',endpoint:'https://example.com/mcp'}})).statusCode,403);
    for(const endpoint of ['http://example.com/mcp','https://127.0.0.1/mcp','https://example.com/mcp?secret=x'])assert.equal((await app.inject({method:'POST',url,headers:adminHeaders,payload:{name:'Bad',endpoint}})).statusCode,400);
    const created=await app.inject({method:'POST',url,headers:adminHeaders,payload:{name:'Remote',endpoint:'https://example.com/mcp',credential:'sensitive-token'}});
    assert.equal(created.statusCode,201);assert.equal(created.body.includes('sensitive-token'),false);
    const id=created.json().connection.id,row=db.prepare('SELECT * FROM mcp_connections WHERE id=?').get(id);
    assert.notEqual(row.credential_ciphertext,'sensitive-token');assert.equal(decryptCredential(row.credential_ciphertext,`mcp:${id}`,oldKey),'sensitive-token');
    assert.equal((await app.inject({method:'GET',url,headers:adminHeaders})).body.includes('sensitive-token'),false);
    assert.throws(()=>rotateProviderKey(db,randomBytes(32).toString('hex'),newKey));
    assert.equal(db.prepare('SELECT credential_ciphertext FROM mcp_connections WHERE id=?').get(id).credential_ciphertext,row.credential_ciphertext);
    rotateProviderKey(db,oldKey,newKey);
    assert.equal(decryptCredential(db.prepare('SELECT credential_ciphertext FROM mcp_connections WHERE id=?').get(id).credential_ciphertext,`mcp:${id}`,newKey),'sensitive-token');
    assert.equal((await app.inject({method:'DELETE',url:`${url}/${id}`,headers:userHeaders})).statusCode,403);
    assert.equal((await app.inject({method:'DELETE',url:`${url}/${id}`,headers:adminHeaders})).statusCode,204);
    assert.equal((await app.inject({method:'GET',url,headers:adminHeaders})).json().connections.length,0);
  }finally{await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});
