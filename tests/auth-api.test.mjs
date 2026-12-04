import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

test('authentication API creates, validates and revokes a session',async()=>{
  const db=openDatabase(':memory:');
  const app=buildApp(db);
  try {
    const user=await createUser(db,'alice','test-password-long','admin');
    let response=await app.inject({method:'POST',url:'/api/auth/login',payload:{username:'alice',password:'wrong-password'}});
    assert.equal(response.statusCode,401);
    response=await app.inject({method:'POST',url:'/api/auth/login',payload:{username:'ALICE',password:'test-password-long'}});
    assert.equal(response.statusCode,200);
    assert.deepEqual(response.json().user,{id:user.id,username:'alice',role:'admin'});
    const session=response.cookies.find(({name})=>name==='watcher_session');
    assert.ok(session?.value);
    assert.equal(session.httpOnly,true);
    assert.equal(session.sameSite,'Strict');
    const header=`watcher_session=${session.value}`;
    response=await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie:header}});
    assert.equal(response.statusCode,200);
    assert.deepEqual(response.json().user,{id:user.id,username:'alice',role:'admin'});
    response=await app.inject({method:'POST',url:'/api/auth/logout',headers:{cookie:header}});
    assert.equal(response.statusCode,204);
    response=await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie:header}});
    assert.equal(response.statusCode,401);
  } finally { await app.close(); }
});
