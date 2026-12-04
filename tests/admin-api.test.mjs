import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

test('administrators manage accounts with isolation and last-admin protection',async()=>{
  const db=openDatabase(':memory:');
  const app=buildApp(db);
  try {
    const admin=await createUser(db,'admin','admin-password-long','admin');
    const regular=await createUser(db,'regular','regular-password-long');
    const adminCookie=`watcher_session=${issueSession(db,admin.id)}`;
    const userCookie=`watcher_session=${issueSession(db,regular.id)}`;
    const headers={cookie:adminCookie,'x-watcher-request':'1'};
    assert.equal((await app.inject({method:'GET',url:'/api/admin/users'})).statusCode,401);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/users',headers:{cookie:userCookie}})).statusCode,403);
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/users/${regular.id}`,headers:{cookie:adminCookie},payload:{suspended:true}})).statusCode,403);
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/users/${admin.id}`,headers,payload:{role:'user'}})).statusCode,409);
    let response=await app.inject({method:'POST',url:'/api/admin/users',headers,payload:{username:'newuser',password:'new-password-long'}});
    assert.equal(response.statusCode,201);
    assert.equal((await app.inject({method:'POST',url:'/api/admin/users',headers,payload:{username:'NEWUSER',password:'new-password-long'}})).statusCode,409);
    response=await app.inject({method:'GET',url:'/api/admin/users',headers});
    assert.equal(response.json().users.length,3);
    assert.ok(response.json().users.every(user=>!('password_hash' in user)));
    response=await app.inject({method:'PATCH',url:`/api/admin/users/${regular.id}`,headers,payload:{suspended:true}});
    assert.equal(response.statusCode,200);
    assert.equal((await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie:userCookie}})).statusCode,401);
    await app.inject({method:'PATCH',url:`/api/admin/users/${regular.id}`,headers,payload:{suspended:false}});
    assert.equal((await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie:userCookie}})).statusCode,401);
  } finally {await app.close();}
});
