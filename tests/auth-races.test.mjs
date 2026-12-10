import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession,revokeSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

function barrier(value){let start,release;const started=new Promise(resolve=>{start=resolve;}),wait=new Promise(resolve=>{release=resolve;});return {started,release,fn:async()=>{start();await wait;return value;}};}
const headers=token=>({'x-watcher-request':'1',cookie:`watcher_session=${token}`});

test('login uses the current role and refuses an account changed while verifying',async()=>{
  const db=openDatabase(':memory:'),gate=barrier(true),app=buildApp(db,{passwordVerifier:gate.fn});
  try{
    const user=await createUser(db,'admin','admin-password-long','admin');
    const pending=app.inject({method:'POST',url:'/api/auth/login',headers:{'x-watcher-request':'1'},payload:{username:'admin',password:'admin-password-long'}});
    await gate.started;db.prepare("UPDATE users SET role='user' WHERE id=?").run(user.id);gate.release();
    const response=await pending;assert.equal(response.statusCode,200);assert.equal(response.json().user.role,'user');
  }finally{await app.close();}
  const db2=openDatabase(':memory:'),gate2=barrier(true),app2=buildApp(db2,{passwordVerifier:gate2.fn});
  try{
    const user=await createUser(db2,'user','user-password-long');
    const pending=app2.inject({method:'POST',url:'/api/auth/login',headers:{'x-watcher-request':'1'},payload:{username:'user',password:'user-password-long'}});
    await gate2.started;db2.prepare('UPDATE users SET password_hash=? WHERE id=?').run('changed',user.id);gate2.release();
    assert.equal((await pending).statusCode,401);assert.equal(db2.prepare('SELECT count(*) AS n FROM sessions').get().n,0);
  }finally{await app2.close();}
});

test('password change cannot complete after the initiating session is revoked',async()=>{
  const db=openDatabase(':memory:'),gate=barrier(true),app=buildApp(db,{passwordVerifier:gate.fn,passwordHasher:async()=> 'new-hash'});
  try{
    const user=await createUser(db,'user','user-password-long'),token=issueSession(db,user.id),before=db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.id).password_hash;
    const pending=app.inject({method:'POST',url:'/api/auth/password',headers:headers(token),payload:{currentPassword:'user-password-long',newPassword:'new-password-long'}});
    await gate.started;revokeSession(db,token);gate.release();
    assert.equal((await pending).statusCode,401);assert.equal(db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.id).password_hash,before);
  }finally{await app.close();}
});

test('account creation cannot complete after administrator privileges are revoked',async()=>{
  const db=openDatabase(':memory:'),gate=barrier('test-hash'),app=buildApp(db,{passwordHasher:gate.fn});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),token=issueSession(db,admin.id);
    const pending=app.inject({method:'POST',url:'/api/admin/users',headers:headers(token),payload:{username:'newuser',password:'new-password-long'}});
    await gate.started;db.prepare("UPDATE users SET role='user' WHERE id=?").run(admin.id);gate.release();
    assert.equal((await pending).statusCode,403);assert.equal(db.prepare('SELECT count(*) AS n FROM users WHERE username=?').get('newuser').n,0);
  }finally{await app.close();}
});

test('ending all sessions prevents an already-verifying login from creating another session',async()=>{
  const db=openDatabase(':memory:'),gate=barrier(true),app=buildApp(db,{passwordVerifier:gate.fn});
  try{
    const user=await createUser(db,'user','user-password-long'),token=issueSession(db,user.id);
    const pending=app.inject({method:'POST',url:'/api/auth/login',headers:{'x-watcher-request':'1'},payload:{username:'user',password:'user-password-long'}});
    await gate.started;
    assert.equal((await app.inject({method:'POST',url:'/api/auth/logout-all',headers:headers(token)})).statusCode,204);
    gate.release();assert.equal((await pending).statusCode,401);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sessions WHERE user_id=?').get(user.id).n,0);
  }finally{gate.release();await app.close();}
});

test('suspending and restoring an account invalidates an already-verifying login',async()=>{
  const db=openDatabase(':memory:'),gate=barrier(true),app=buildApp(db,{passwordVerifier:gate.fn});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long'),token=issueSession(db,admin.id);
    const pending=app.inject({method:'POST',url:'/api/auth/login',headers:{'x-watcher-request':'1'},payload:{username:'user',password:'user-password-long'}});
    await gate.started;
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:headers(token),payload:{suspended:true}})).statusCode,200);
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:headers(token),payload:{suspended:false}})).statusCode,200);
    gate.release();assert.equal((await pending).statusCode,401);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sessions WHERE user_id=?').get(user.id).n,0);
  }finally{gate.release();await app.close();}
});
