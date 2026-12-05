import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {encryptCredential,decryptCredential} from '../server/secrets.mjs';
import {buildApp} from '../server/index.mjs';

test('provider secrets are authenticated and bound to their provider',()=>{
  process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const a=encryptCredential('secret-value','provider-a'), b=encryptCredential('secret-value','provider-a');
  assert.notEqual(a,b); assert.ok(!a.includes('secret-value'));
  assert.equal(decryptCredential(a,'provider-a'),'secret-value');
  assert.throws(()=>decryptCredential(a,'provider-b'));
  assert.throws(()=>decryptCredential(a.slice(0,-2)+(a.endsWith('00')?'01':'00'),'provider-a'));
});
test('provider configuration requires an admin and never returns credentials',async()=>{
  process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const db=openDatabase(':memory:'),app=buildApp(db);
  try {
    const admin=await createUser(db,'admin','admin-password-long','admin');
    const user=await createUser(db,'user','user-password-long');
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const payload={name:'Provider',endpoint:'https://example.com/v1',credential:'private-api-key'};
    assert.equal((await app.inject({method:'POST',url:'/api/admin/providers',headers:{cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'},payload})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{...payload,endpoint:'http://example.com'}})).statusCode,400);
    let response=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload});
    assert.equal(response.statusCode,201); assert.ok(!response.body.includes(payload.credential));
    const id=response.json().provider.id;
    const stored=db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get(id).credential_ciphertext;
    assert.equal(decryptCredential(stored,id),payload.credential);
    const detailsUrl=`/api/admin/providers/${id}/details`;
    const userHeaders={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    assert.equal((await app.inject({method:'PUT',url:detailsUrl,headers:userHeaders,payload:{name:'Other',endpoint:'https://other.example'}})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:detailsUrl,headers,payload:{name:'Other',endpoint:'https://127.0.0.1/'}})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url:detailsUrl,headers,payload:{name:'Other',endpoint:'https://example.com/?key=secret'}})).statusCode,400);
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:true}});
    response=await app.inject({method:'PUT',url:detailsUrl,headers,payload:{name:'Renamed',endpoint:payload.endpoint}});
    assert.equal(response.json().provider.enabled,1);
    response=await app.inject({method:'PUT',url:detailsUrl,headers,payload:{name:'Renamed',endpoint:'https://other.example/v1/chat'}});
    assert.equal(response.statusCode,200);assert.equal(response.json().provider.enabled,0);assert.ok(!response.body.includes(payload.credential));
    assert.equal(db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get(id).credential_ciphertext,stored);
    response=await app.inject({method:'GET',url:'/api/admin/providers',headers});
    assert.ok(!response.body.includes('credential')); assert.ok(!response.body.includes(payload.credential));
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/credential`,headers,payload:{credential:'replacement'}})).statusCode,204);
    assert.equal(decryptCredential(db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get(id).credential_ciphertext,id),'replacement');
    delete process.env.WATCHER_SECRET_KEY;
    assert.equal((await app.inject({method:'POST',url:'/api/admin/providers',headers,payload})).statusCode,503);
  } finally {delete process.env.WATCHER_SECRET_KEY; await app.close();}
});
