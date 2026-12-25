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


test('audit category filters are admin-only and paginate within the chosen category',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`};
    const insert=db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)');
    for(let i=0;i<55;i++){insert.run(admin.id,`provider.fixture:${i}`,Date.now());insert.run(admin.id,`mcp.fixture:${i}`,Date.now());}
    assert.equal((await app.inject({method:'GET',url:'/api/admin/audit?category=provider',headers:{cookie:`watcher_session=${issueSession(db,user.id)}`}})).statusCode,403);
    for(const category of ['provider%25','unknown','provider&category=mcp'])assert.equal((await app.inject({method:'GET',url:`/api/admin/audit?category=${category}`,headers})).statusCode,400);
    const first=(await app.inject({method:'GET',url:'/api/admin/audit?category=provider',headers})).json();
    assert.equal(first.events.length,50);assert.ok(first.nextBefore);assert.ok(first.events.every(event=>event.action.startsWith('provider.')));
    const second=(await app.inject({method:'GET',url:`/api/admin/audit?category=provider&before=${first.nextBefore}`,headers})).json();
    assert.equal(second.events.length,5);assert.equal(second.nextBefore,null);assert.ok(second.events.every(event=>event.action.startsWith('provider.')));
    assert.equal(new Set([...first.events,...second.events].map(event=>event.id)).size,55);
  }finally{await app.close();}
});


test('audit actor and category filters compose across pages',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`},insert=db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)');
    for(let i=0;i<55;i++){insert.run(user.id,`provider.fixture:${i}`,Date.now());insert.run(admin.id,`provider.other:${i}`,Date.now());insert.run(user.id,`mcp.fixture:${i}`,Date.now());}
    for(const suffix of ['actor=','actor=a&actor=b','actor=%00','actor='+('a'.repeat(129))])assert.equal((await app.inject({method:'GET',url:`/api/admin/audit?${suffix}`,headers})).statusCode,400);
    assert.equal((await app.inject({method:'GET',url:`/api/admin/audit?actor=${user.id}`,headers:{cookie:`watcher_session=${issueSession(db,user.id)}`}})).statusCode,403);
    const plan=db.prepare('EXPLAIN QUERY PLAN SELECT a.id FROM audit_logs a WHERE a.id<? AND a.actor_id=? ORDER BY a.id DESC LIMIT 51').all(Number.MAX_SAFE_INTEGER,user.id);assert.ok(plan.some(row=>row.detail.includes('audit_logs_actor_id')));
    const base=`/api/admin/audit?category=provider&actor=${user.id}`,first=(await app.inject({method:'GET',url:base,headers})).json();
    assert.equal(first.events.length,50);assert.ok(first.nextBefore);assert.ok(first.events.every(event=>event.actor==='user'&&event.action.startsWith('provider.fixture:')));
    const second=(await app.inject({method:'GET',url:`${base}&before=${first.nextBefore}`,headers})).json();assert.equal(second.events.length,5);assert.equal(second.nextBefore,null);assert.equal(new Set([...first.events,...second.events].map(event=>event.id)).size,55);
  }finally{await app.close();}
});
