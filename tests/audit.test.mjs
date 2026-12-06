import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

test('audit activity is admin-only, paginated, and excludes secrets',async()=>{
  process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const db=openDatabase(':memory:'),app=buildApp(db);
  try {
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    assert.equal((await app.inject({method:'GET',url:'/api/admin/audit'})).statusCode,401);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/audit',headers:{cookie:`watcher_session=${issueSession(db,user.id)}`}})).statusCode,403);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/audit?before=bad',headers})).statusCode,400);
    let response=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{name:'Provider',endpoint:'https://example.com/chat',credential:'test-secret'}});
    const provider=response.json().provider.id;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${provider}`,headers,payload:{enabled:true}});
    const insert=db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)');
    for(let i=0;i<55;i++)insert.run(admin.id,`fixture:${i}`,Date.now());
    response=await app.inject({method:'GET',url:'/api/admin/audit',headers});
    assert.equal(response.json().events.length,50);assert.ok(response.json().nextBefore);assert.ok(!response.body.includes('test-secret'));
    const older=await app.inject({method:'GET',url:`/api/admin/audit?before=${response.json().nextBefore}`,headers});
    assert.equal(older.json().events.length,7);assert.ok(older.json().events.some(event=>event.action===`provider.enable:${provider}`));
    assert.equal(older.json().nextBefore,null);
  } finally {delete process.env.WATCHER_SECRET_KEY;await app.close();}
});

test('account and provider changes roll back if auditing fails',async()=>{
  process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const db=openDatabase(':memory:'),app=buildApp(db);
  try {
    const admin=await createUser(db,'admin','admin-password-long','admin');
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const provider=(await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{name:'Provider',endpoint:'https://example.com/chat',credential:'secret'}})).json().provider.id;
    db.exec("CREATE TRIGGER block_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
    assert.equal((await app.inject({method:'POST',url:'/api/admin/users',headers,payload:{username:'newuser',password:'new-password-long'}})).statusCode,500);
    assert.equal(db.prepare("SELECT count(*) AS n FROM users WHERE username='newuser'").get().n,0);
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/providers/${provider}`,headers,payload:{enabled:true}})).statusCode,500);
    assert.equal(db.prepare('SELECT enabled FROM providers WHERE id=?').get(provider).enabled,0);
  } finally {delete process.env.WATCHER_SECRET_KEY;await app.close();}
});
