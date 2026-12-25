import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Readable} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession,revokeSession} from '../server/auth.mjs';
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
    assert.equal((await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{...payload,name:'Bad\u202ename'}})).statusCode,400);
    for(const credential of ['bad\u0000key','bad\u0001key','bad\u007fkey','bad🙂key','x'.repeat(4097)]){
      const rejected=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{...payload,credential}});assert.equal(rejected.statusCode,400);assert.doesNotMatch(rejected.body,/bad/);
    }
    let response=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload});
    assert.equal(response.statusCode,201); assert.ok(!response.body.includes(payload.credential));
    const id=response.json().provider.id;
    const stored=db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get(id).credential_ciphertext;
    assert.equal(decryptCredential(stored,id),payload.credential);
    for(const credential of ['bad\u0000key','bad\u0001key','bad\u007fkey','bad🙂key']){
      const rejected=await app.inject({method:'PUT',url:`/api/admin/providers/${id}/credential`,headers,payload:{credential}});assert.equal(rejected.statusCode,400);assert.doesNotMatch(rejected.body,/bad/);
      assert.equal(db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get(id).credential_ciphertext,stored);
    }

    const authUrl=`/api/admin/providers/${id}/authentication`;
    const regularHeaders={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    assert.equal((await app.inject({method:'PUT',url:authUrl,headers:regularHeaders,payload:{mode:'api-key'}})).statusCode,403);
    for(const mode of ['custom','Authorization',''])assert.equal((await app.inject({method:'PUT',url:authUrl,headers,payload:{mode}})).statusCode,400);
    const before=db.prepare('SELECT COALESCE((SELECT epoch FROM provider_security_epochs WHERE provider_id=?),0) AS epoch').get(id).epoch;
    assert.equal((await app.inject({method:'PUT',url:authUrl,headers,payload:{mode:'bearer'}})).statusCode,200);
    assert.equal(db.prepare('SELECT COALESCE((SELECT epoch FROM provider_security_epochs WHERE provider_id=?),0) AS epoch').get(id).epoch,before);
    assert.equal((await app.inject({method:'PUT',url:authUrl,headers,payload:{mode:'x-api-key'}})).statusCode,200);
    assert.ok(db.prepare('SELECT epoch FROM provider_security_epochs WHERE provider_id=?').get(id).epoch>before);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/providers',headers})).json().providers.find(p=>p.id===id).auth_mode,'x-api-key');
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
    assert.ok(!response.body.includes('credential_ciphertext')); assert.ok(!response.body.includes(payload.credential));
    const epoch=response.json().providers.find(provider=>provider.id===id).config_epoch;assert.ok(Number.isInteger(epoch));
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/credential`,headers,payload:{credential:'replacement'}})).statusCode,204);
    assert.ok((await app.inject({method:'GET',url:'/api/admin/providers',headers})).json().providers.find(provider=>provider.id===id).config_epoch>epoch);
    assert.equal(decryptCredential(db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get(id).credential_ciphertext,id),'replacement');
    delete process.env.WATCHER_SECRET_KEY;
    assert.equal((await app.inject({method:'POST',url:'/api/admin/providers',headers,payload})).statusCode,503);
  } finally {delete process.env.WATCHER_SECRET_KEY; await app.close();}
});


test('provider discovery rejects restored authorization and configuration changes across instances',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const dir=mkdtempSync(join(tmpdir(),'watcher-provider-discover-')),path=join(dir,'db.sqlite');let started,release,gate;
  const providerModels=async(_endpoint,{signal})=>{started();await gate;return ['private-fixture'];};
  const db=openDatabase(path),other=openDatabase(path),app=buildApp(db,{providerModels});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),cipher=encryptCredential('fixture-key','provider');
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Fixture','https://example.com/v1/chat/completions',cipher);
    for(const change of ['role','enabled','credential','endpoint','discovery','authentication']){
      const token=issueSession(db,admin.id),headers={cookie:`watcher_session=${token}`,'x-watcher-request':'1'};
      const ready=new Promise(resolve=>{started=resolve;});gate=new Promise(resolve=>{release=resolve;});
      const pending=app.inject({method:'POST',url:'/api/admin/providers/provider/discover',headers,payload:{}});await ready;
      other.exec('BEGIN IMMEDIATE');
      if(change==='role'){other.prepare("UPDATE users SET role='user' WHERE id=?").run(admin.id);other.prepare("UPDATE users SET role='admin' WHERE id=?").run(admin.id);}
      if(change==='enabled')other.exec("UPDATE providers SET enabled=0 WHERE id='provider'; UPDATE providers SET enabled=1 WHERE id='provider';");
      if(change==='credential'){other.prepare('UPDATE providers SET credential_ciphertext=? WHERE id=?').run('temporary','provider');other.prepare('UPDATE providers SET credential_ciphertext=? WHERE id=?').run(cipher,'provider');}
      if(change==='endpoint')other.exec("UPDATE providers SET endpoint='https://other.example/v1/chat/completions' WHERE id='provider'; UPDATE providers SET endpoint='https://example.com/v1/chat/completions' WHERE id='provider';");
      if(change==='discovery')other.exec("INSERT INTO provider_discovery_options VALUES('provider','/alternate/models'); DELETE FROM provider_discovery_options WHERE provider_id='provider';");
      if(change==='authentication')other.exec("INSERT INTO provider_auth_options VALUES('provider','api-key'); DELETE FROM provider_auth_options WHERE provider_id='provider';");
      other.exec('COMMIT');release();const response=await pending;
      assert.equal(response.statusCode,403,change);assert.doesNotMatch(response.body,/private-fixture/);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,0);
  }finally{release?.();await app.close();other.close();rmSync(dir,{recursive:true,force:true});if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});

test('provider discovery aborts when its administrator session is revoked', {timeout:5000},async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');let started;
  const providerModels=async(_endpoint,{signal})=>{started();await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));return [];};
  const db=openDatabase(':memory:'),app=buildApp(db,{providerModels});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin');db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Fixture','https://example.com/v1/chat/completions',encryptCredential('fixture-key','provider'));
    const token=issueSession(db,admin.id),ready=new Promise(resolve=>{started=resolve;});
    const pending=app.inject({method:'POST',url:'/api/admin/providers/provider/discover',headers:{cookie:`watcher_session=${token}`,'x-watcher-request':'1'},payload:{}});
    await ready;revokeSession(db,token);const response=await pending;
    assert.notEqual(response.statusCode,200);assert.equal(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,0);
  }finally{await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});


test('manual model registration rejects control characters while preserving provider ID syntax',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,0)').run('provider','Fixture','https://example.com/v1/chat/completions','fixture');
    const url='/api/admin/providers/provider/models';
    for(const model of ['model\nname','\tmodel','model\u0000name','model\u0085name','model\u202ename','model\u2066name','model\u061cname','model\ud800','model\udfff','\ud800x\udc00'])assert.equal((await app.inject({method:'POST',url,headers,payload:{model}})).statusCode,400);
    for(const model of ['org/model:2026','model with spaces','模型-v1.2','نموذج-v1','👩‍💻-v1']){
      const response=await app.inject({method:'POST',url,headers,payload:{model:` ${model} `}});assert.equal(response.statusCode,201);assert.equal(response.json().model.model_id,model);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM models').get().n,5);
  }finally{await app.close();}
});


test('HTTPS providers can be configured without a credential and later add or remove one',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;delete process.env.WATCHER_SECRET_KEY;let seenDiscovery,seenStream;
  const db=openDatabase(':memory:'),app=buildApp(db,{providerModels:async(_url,options)=>{seenDiscovery=options;return ['fixture'];},providerStream:async(_url,options)=>{seenStream=options;return Readable.from(['data: [DONE]\n\n']);}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{name:'No key',endpoint:'https://example.com/v1/chat/completions'}});assert.equal(created.statusCode,201);const id=created.json().provider.id;
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/authentication`,headers,payload:{mode:'api-key'}})).statusCode,200);
    const registered=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models`,headers,payload:{model:'fixture'}}),model=registered.json().model.id;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:true}});
    assert.equal((await app.inject({method:'POST',url:`/api/admin/providers/${id}/discover`,headers,payload:{}})).statusCode,200);assert.equal(seenDiscovery.credential,undefined);assert.equal(seenDiscovery.authMode,'api-key');
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload:{model,messages:[{role:'user',content:'fixture'}]}})).statusCode,200);assert.equal(seenStream.credential,undefined);assert.equal(seenStream.authMode,'api-key');
    assert.equal((await app.inject({method:'GET',url:'/api/admin/providers',headers})).json().providers[0].has_credential,0);
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/credential`,headers,payload:{credential:'fixture-key'}})).statusCode,503);
    process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/credential`,headers,payload:{credential:'fixture-key'}})).statusCode,204);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/providers',headers})).json().providers[0].has_credential,1);
    assert.equal((await app.inject({method:'POST',url:`/api/admin/providers/${id}/discover`,headers,payload:{}})).statusCode,200);assert.equal(seenDiscovery.credential,'fixture-key');
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/credential`,headers,payload:{credential:null}})).statusCode,204);
    assert.equal((await app.inject({method:'POST',url:`/api/admin/providers/${id}/discover`,headers,payload:{}})).statusCode,200);assert.equal(seenDiscovery.credential,undefined);
    assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/credential`,headers,payload:{credential:'bad\nkey'}})).statusCode,400);
  }finally{await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});

test('legacy review names remain usable and a provider can be renamed',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>Readable.from(['data: [DONE]\n\n'])});
  try{
    const admin=await createUser(db,'legacy-admin','legacy-password-long','admin'),name='Legacy\u202eprovider';
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('legacy-provider',name,'https://example.com/v1/chat/completions','');
    db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('legacy-model','legacy-provider','fixture');
    db.prepare('INSERT INTO mcp_connections VALUES(?,?,?,NULL)').run('legacy-mcp',name,'https://example.com/mcp');
    const providers=await app.inject({method:'GET',url:'/api/admin/providers',headers});assert.equal(providers.json().providers[0].name,name);
    const connections=await app.inject({method:'GET',url:'/api/admin/mcp-connections',headers});assert.equal(connections.json().connections[0].name,name);
    const payload={model:'legacy-model',messages:[{role:'user',content:'hello'}]};
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload})).statusCode,200);
    const url='/api/admin/providers/legacy-provider/details',endpoint='https://example.com/v1/chat/completions';
    assert.equal((await app.inject({method:'PUT',url,headers,payload:{name,endpoint}})).statusCode,400);
    const renamed=await app.inject({method:'PUT',url,headers,payload:{name:'Renamed provider',endpoint}});assert.equal(renamed.statusCode,200);assert.equal(renamed.json().provider.enabled,1);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload})).statusCode,200);
  }finally{await app.close();}
});
