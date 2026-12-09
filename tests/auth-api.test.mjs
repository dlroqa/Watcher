import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {scryptSync} from 'node:crypto';

test('authentication API creates, validates and revokes a session',async()=>{
  const db=openDatabase(':memory:');
  const app=buildApp(db);
  try {
    const user=await createUser(db,'alice','test-password-long','admin');
    let response=await app.inject({method:'POST',url:'/api/auth/login',headers:{'x-watcher-request':'1'},payload:{username:'alice',password:'wrong-password'}});
    assert.equal(response.statusCode,401);
    response=await app.inject({method:'POST',url:'/api/auth/login',headers:{'x-watcher-request':'1'},payload:{username:'ALICE',password:'test-password-long'}});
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
    response=await app.inject({method:'POST',url:'/api/auth/logout',headers:{cookie:header,'x-watcher-request':'1'}});
    assert.equal(response.statusCode,204);
    response=await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie:header}});
    assert.equal(response.statusCode,401);
  } finally { await app.close(); }
});

test('legacy scrypt account upgrades only after successful authentication',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try {
    const user=await createUser(db,'legacy','legacy-password-long');
    const salt=Buffer.alloc(16,7),key=scryptSync('legacy-password-long',salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024});
    const legacy=`scrypt:${salt.toString('hex')}:${key.toString('hex')}`;
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(legacy,user.id);
    const headers={'x-watcher-request':'1'};
    assert.equal((await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{username:'legacy',password:'incorrect'}})).statusCode,401);
    assert.equal(db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.id).password_hash,legacy);
    assert.equal((await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{username:'legacy',password:'legacy-password-long'}})).statusCode,200);
    assert.ok(db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.id).password_hash.startsWith('$argon2id$'));
    assert.equal((await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{username:'legacy',password:'legacy-password-long'}})).statusCode,200);
  } finally {await app.close();}
});

test('account creation rejects malformed Unicode passwords without creating a user',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const admin=await createUser(db,'admin','valid-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'},password='invalid-pass-\ud800';
    assert.equal((await app.inject({method:'POST',url:'/api/admin/users',headers,payload:{username:'new-user',password}})).statusCode,400);
    assert.equal((await app.inject({method:'POST',url:'/api/auth/register',headers,payload:{username:'new-user',password,token:'0'.repeat(64)}})).statusCode,400);
    assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n,1);
  }finally{await app.close();}
});

test('legacy passwords outside new-password rules can sign in and be changed',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db),headers={'x-watcher-request':'1'};
  try{
    for(const [username,password] of [['old-short','short'],['old-unicode','legacy-pass-\ud800']]){
      const user=await createUser(db,username,'temporary-password-long');const salt=Buffer.alloc(16,7),key=scryptSync(password,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024}),legacy=`scrypt:${salt.toString('hex')}:${key.toString('hex')}`;
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(legacy,user.id);
      const login=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{username,password}});assert.equal(login.statusCode,200);assert.equal(db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.id).password_hash,legacy);
      const cookie=login.headers['set-cookie'].split(';')[0];
      assert.equal((await app.inject({method:'POST',url:'/api/auth/password',headers:{...headers,cookie},payload:{currentPassword:password,newPassword:'replacement-\ud800'}})).statusCode,400);
      assert.equal((await app.inject({method:'POST',url:'/api/auth/password',headers:{...headers,cookie},payload:{currentPassword:password,newPassword:'replacement-password-long'}})).statusCode,204);
    }
  }finally{await app.close();}
});

test('login throttling and password change revoke all sessions',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  const headers={'x-watcher-request':'1'};
  try {
    await createUser(db,'alice','test-password-long');
    assert.equal((await app.inject({method:'POST',url:'/api/auth/login',payload:{username:'alice',password:'test-password-long'}})).statusCode,403);
    let response=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{username:'alice',password:'test-password-long'}});
    const cookie=`watcher_session=${response.cookies[0].value}`;
    response=await app.inject({method:'POST',url:'/api/auth/password',headers:{...headers,cookie},payload:{currentPassword:'wrong',newPassword:'new-password-long'}});
    assert.equal(response.statusCode,401);
    response=await app.inject({method:'POST',url:'/api/auth/password',headers:{...headers,cookie},payload:{currentPassword:'test-password-long',newPassword:'new-password-long'}});
    assert.equal(response.statusCode,204);
    assert.equal((await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie}})).statusCode,401);
    assert.equal((await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{username:'alice',password:'new-password-long'}})).statusCode,200);
    for(let i=0;i<8;i++) await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{username:'missing',password:'wrong'}});
    assert.equal((await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{username:'alice',password:'new-password-long'}})).statusCode,429);
  } finally {await app.close();}
});

test('password change attempts are limited per account',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db),headers={'x-watcher-request':'1'};
  try {
    await createUser(db,'alice','test-password-long');
    const response=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{username:'alice',password:'test-password-long'}});
    const cookie=`watcher_session=${response.cookies[0].value}`;
    for(let i=0;i<10;i++)assert.equal((await app.inject({method:'POST',url:'/api/auth/password',headers:{...headers,cookie},payload:{currentPassword:'wrong',newPassword:'new-password-long'}})).statusCode,401);
    assert.equal((await app.inject({method:'POST',url:'/api/auth/password',headers:{...headers,cookie},payload:{currentPassword:'test-password-long',newPassword:'new-password-long'}})).statusCode,429);
    assert.equal((await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie}})).statusCode,200);
  } finally {await app.close();}
});

test('ending all sessions affects only the authenticated account',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const alice=await createUser(db,'alice','test-password-long'),bob=await createUser(db,'bob','another-password-long');
    const {issueSession}=await import('../server/auth.mjs');
    const first=issueSession(db,alice.id),second=issueSession(db,alice.id),other=issueSession(db,bob.id);
    const cookie=token=>`watcher_session=${token}`;
    assert.equal((await app.inject({method:'POST',url:'/api/auth/logout-all',headers:{cookie:cookie(first)}})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:'/api/auth/logout-all',headers:{'x-watcher-request':'1'}})).statusCode,401);
    const response=await app.inject({method:'POST',url:'/api/auth/logout-all',headers:{cookie:cookie(first),'x-watcher-request':'1'}});
    assert.equal(response.statusCode,204);assert.equal(response.cookies[0].value,'');
    for(const token of [first,second])assert.equal((await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie:cookie(token)}})).statusCode,401);
    assert.equal((await app.inject({method:'GET',url:'/api/auth/me',headers:{cookie:cookie(other)}})).statusCode,200);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE actor_id=? AND action='session.revoke_all'").get(alice.id).n,1);
  }finally{await app.close();}
});
