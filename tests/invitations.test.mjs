import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

test('invitations are admin-only, expire, and can be redeemed once',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db),write={'x-watcher-request':'1'};
  try {
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const adminHeaders={...write,cookie:`watcher_session=${issueSession(db,admin.id)}`};
    const userHeaders={...write,cookie:`watcher_session=${issueSession(db,user.id)}`};
    assert.equal((await app.inject({method:'POST',url:'/api/admin/invitations',headers:userHeaders})).statusCode,403);
    let result=await app.inject({method:'POST',url:'/api/admin/invitations',headers:adminHeaders});
    assert.equal(result.statusCode,201);const token=result.json().token;
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM invitations').all()).includes(token));
    const register=username=>app.inject({method:'POST',url:'/api/auth/register',headers:write,payload:{token,username,password:'invited-password-long'}});
    assert.equal((await register('user')).statusCode,409);
    const responses=await Promise.all([register('alice'),register('bob')]);
    assert.deepEqual(responses.map(r=>r.statusCode).sort(),[201,400]);
    const created=db.prepare("SELECT username,role FROM users WHERE username IN ('alice','bob')").all();
    assert.equal(created.length,1);assert.equal(created[0].role,'user');
    result=await app.inject({method:'POST',url:'/api/admin/invitations',headers:adminHeaders});
    const revoked=result.json();
    let pending=await app.inject({method:'GET',url:'/api/admin/invitations',headers:adminHeaders});
    assert.equal(pending.json().invitations.length,1);assert.ok(!pending.body.includes(revoked.token));
    assert.equal((await app.inject({method:'POST',url:`/api/admin/invitations/${revoked.id}/revoke`,headers:userHeaders})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:`/api/admin/invitations/${revoked.id}/revoke`,headers:adminHeaders})).statusCode,204);
    assert.equal((await app.inject({method:'POST',url:'/api/auth/register',headers:write,payload:{token:revoked.token,username:'revoked',password:'invited-password-long'}})).statusCode,400);
    pending=await app.inject({method:'GET',url:'/api/admin/invitations',headers:adminHeaders});assert.equal(pending.json().invitations.length,0);
    result=await app.inject({method:'POST',url:'/api/admin/invitations',headers:adminHeaders});
    const expired=result.json().token;db.prepare('UPDATE invitations SET expires_at=0 WHERE used_at IS NULL').run();
    assert.equal((await app.inject({method:'POST',url:'/api/auth/register',headers:write,payload:{token:expired,username:'late',password:'invited-password-long'}})).statusCode,400);
  } finally {await app.close();}
});
