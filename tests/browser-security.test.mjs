import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

test('state-changing requests reject cross-origin browser requests and responses prevent caching',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try {
    await createUser(db,'alice','test-password-long');
    const payload={username:'alice',password:'test-password-long'};
    const headers={host:'watcher.example','x-watcher-request':'1'};
    for(const extra of [{origin:'https://attacker.example'},{origin:'null'},{origin:'https://watcher.example', 'sec-fetch-site':'same-site'}]){
      const result=await app.inject({method:'POST',url:'/api/auth/login',headers:{...headers,...extra},payload});
      assert.equal(result.statusCode,403);assert.equal(result.headers['cache-control'],'no-store');
    }
    const result=await app.inject({method:'POST',url:'/api/auth/login',headers:{...headers,origin:'https://watcher.example','sec-fetch-site':'same-origin'},payload});
    assert.equal(result.statusCode,200);
    assert.equal(result.headers['cache-control'],'no-store');
    assert.equal(result.headers['x-content-type-options'],'nosniff');
    assert.match(result.headers['content-security-policy'],/frame-ancestors 'none'/);
    assert.equal(result.headers['referrer-policy'],'no-referrer');
  } finally {await app.close();}
});
