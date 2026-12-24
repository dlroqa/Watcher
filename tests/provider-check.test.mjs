import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {randomBytes,createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {checkSyntheticStream} from '../server/provider-check.mjs';
import {encryptCredential} from '../server/secrets.mjs';

test('synthetic stream check requires complete nonempty bounded output',async()=>{
  await checkSyntheticStream(Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\r','\n\r\ndata: [DONE]\r\r']));
  await assert.rejects(checkSyntheticStream(Readable.from(['data: [DONE]\n\n'])),/nonempty|text stream/);
  await assert.rejects(checkSyntheticStream(Readable.from([`data: ${JSON.stringify({choices:[{delta:{content:' \t\n\u2003'}}]})}\n\ndata: [DONE]\n\n`])),/text stream/);
  await checkSyntheticStream(Readable.from([`data: ${JSON.stringify({choices:[{delta:{content:'  '}}]})}\n\ndata: ${JSON.stringify({choices:[{delta:{content:' x '}}]})}\n\ndata: [DONE]\n\n`]));
  await assert.rejects(checkSyntheticStream(Readable.from(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'])),/text stream/);
  await assert.rejects(checkSyntheticStream(Readable.from(['data: '+ 'x'.repeat(262145)])),/limit/);
});

test('synthetic checks reject events that chat cannot complete',async()=>{
  const text='data: {"choices":[{"delta":{"content":"private fixture"}}]}\n\n',done='data: [DONE]\n\n';
  const rejected=['null','[]','not-json private fixture',JSON.stringify({error:{message:'private fixture'}}),
    JSON.stringify({}),JSON.stringify({choices:'invalid'}),JSON.stringify({choices:[null]}),JSON.stringify({choices:[{}]}),
    JSON.stringify({choices:[{delta:'invalid'}]}),JSON.stringify({choices:[{delta:{tool_calls:{name:'private fixture'}}}]}),
    JSON.stringify({choices:[{delta:{content:'one'}},{delta:{content:'private fixture'}}]}),
    JSON.stringify({choices:[{index:1,delta:{content:'private fixture'}}]}),
    JSON.stringify({choices:[{index:0,delta:{role:'private fixture'}}]}),
    JSON.stringify({choices:[{delta:{refusal:'private fixture refusal'}}]}),
    JSON.stringify({choices:[{delta:{refusal:{secret:'private fixture'}}}]}),
    JSON.stringify({choices:[{delta:{content:[{text:'private fixture'}]}}]}),
    ...['length','content_filter','tool_calls','function_call','private fixture'].map(finish_reason=>JSON.stringify({choices:[{delta:{},finish_reason}]})),
    JSON.stringify({choices:[{delta:{},finish_reason:{secret:'private fixture'}}]}),
    JSON.stringify({choices:[{delta:{tool_calls:[{function:{name:'private fixture'}}]}}]}),
    JSON.stringify({choices:[{delta:{function_call:{name:'private fixture'}}}]})];
  for(const event of rejected)await assert.rejects(checkSyntheticStream(Readable.from([text,`data: ${event}\n\n`,done])),error=>!error.message.includes('private fixture'));
  await checkSyntheticStream(Readable.from([text,'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n','data: {"choices":[],"usage":{"total_tokens":3}}\n\n',done]));
  await assert.rejects(checkSyntheticStream(Readable.from([text,'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',text,done])),/after completion/);
});

test('older synthetic evidence is not treated as verified under stricter checks',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Fixture','https://example.com/v1/chat/completions','cipher');
    db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    const epoch=db.prepare('SELECT epoch FROM provider_security_epochs WHERE provider_id=?').get('provider').epoch;
    const oldHash=createHash('sha256').update(JSON.stringify(['chat-stream-v9','provider','fixture','https://example.com/v1/chat/completions','cipher',0,'max_tokens','',epoch,64,0])).digest('hex');
    db.prepare('INSERT INTO model_checks VALUES(?,?,?)').run('model',oldHash,Date.now());
    const response=await app.inject({method:'GET',url:'/api/admin/providers/provider/models',headers});
    assert.equal(response.statusCode,200);assert.deepEqual(response.json().models[0].capabilities.verified,[]);assert.equal(response.json().models[0].capabilities.checkedAt,null);
  }finally{await app.close();}
});

test('failed synthetic checks do not save verification evidence',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>Readable.from(['data: {"choices":[{"delta":{"content":"private fixture"},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'])});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Fixture','https://example.com/v1/chat/completions','');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    const response=await app.inject({method:'POST',url:'/api/admin/providers/provider/models/model/check',headers,payload:{confirm:true}});
    assert.equal(response.statusCode,502);assert.doesNotMatch(response.body,/private fixture/);assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);
  }finally{await app.close();}
});

test('a model check cannot record evidence after the provider is disabled',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  let start,release;const started=new Promise(resolve=>{start=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>{start();await gate;return Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{name:'Cloud',endpoint:'https://example.com/v1/chat/completions',credential:'fixture'}});const id=created.json().provider.id;
    const registered=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models`,headers,payload:{model:'fixture'}});const model=registered.json().model.id;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:true}});
    const pending=app.inject({method:'POST',url:`/api/admin/providers/${id}/models/${model}/check`,headers,payload:{confirm:true}});await started;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:false}});release();
    assert.equal((await pending).statusCode,403);assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);
  }finally{release();await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});

test('a model check cannot record evidence after a fast disable and restore',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');let onStarted,release,gate;
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>{onStarted();await gate;return Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{name:'Cloud',endpoint:'https://example.com/v1/chat/completions',credential:'fixture'}}),id=created.json().provider.id;
    const registered=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models`,headers,payload:{model:'fixture'}}),model=registered.json().model.id;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:true}});
    for(const url of [`/api/admin/providers/${id}`,`/api/admin/providers/${id}/models/${model}`]){
      const started=new Promise(resolve=>{onStarted=resolve;});gate=new Promise(resolve=>{release=resolve;});
      const pending=app.inject({method:'POST',url:`/api/admin/providers/${id}/models/${model}/check`,headers,payload:{confirm:true}});await started;
      await app.inject({method:'PATCH',url,headers,payload:{enabled:false}});await app.inject({method:'PATCH',url,headers,payload:{enabled:true}});release();
      assert.notEqual((await pending).statusCode,200);assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);
    }
  }finally{release?.();await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});

test('administrator confirms a bounded model check and records only matching evidence',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');let seen;
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async(endpoint,options)=>{seen={endpoint,...options};return Readable.from(['data: {"choices":[{"delta":{"content":"private fixture response"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),ah=headers(admin.id),uh=headers(user.id);
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers:ah,payload:{name:'Cloud',endpoint:'https://example.com/v1/chat/completions',credential:'private-key'}});const id=created.json().provider.id;
    const registered=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models`,headers:ah,payload:{model:'fixture'}});const model=registered.json().model.id,url=`/api/admin/providers/${id}/models/${model}/check`;
    assert.equal((await app.inject({method:'POST',url,headers:uh,payload:{confirm:true}})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url,headers:ah,payload:{}})).statusCode,400);
    assert.equal((await app.inject({method:'POST',url,headers:ah,payload:{confirm:true}})).statusCode,503);
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers:ah,payload:{enabled:true}});
    const checked=await app.inject({method:'POST',url,headers:ah,payload:{confirm:true}});assert.equal(checked.statusCode,200);assert.ok(!checked.body.includes('private fixture response'));assert.ok(!checked.body.includes('private-key'));
    assert.equal(seen.body.max_tokens,64);assert.deepEqual(seen.body.messages,[{role:'user',content:'Reply with the word READY.'}]);
    assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(admin.id).requests,1);
    let models=(await app.inject({method:'GET',url:`/api/admin/providers/${id}/models`,headers:ah})).json().models;
    assert.deepEqual(models[0].capabilities.verified,['streaming_chat']);assert.ok(models[0].capabilities.checkedAt);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/operations',headers:ah})).json().enabledModelsWithCurrentChecks,1);
    const modelUrl=`/api/admin/providers/${id}/models/${model}`;
    await app.inject({method:'PATCH',url:modelUrl,headers:ah,payload:{enabled:false}});await app.inject({method:'PATCH',url:modelUrl,headers:ah,payload:{enabled:true}});
    models=(await app.inject({method:'GET',url:`/api/admin/providers/${id}/models`,headers:ah})).json().models;assert.deepEqual(models[0].capabilities.verified,[]);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/operations',headers:ah})).json().enabledModelsWithCurrentChecks,0);
    assert.equal((await app.inject({method:'POST',url,headers:ah,payload:{confirm:true}})).statusCode,200);
    models=(await app.inject({method:'GET',url:`/api/admin/providers/${id}/models`,headers:ah})).json().models;assert.deepEqual(models[0].capabilities.verified,['streaming_chat']);

    await app.inject({method:'PUT',url:'/api/admin/settings',headers:ah,payload:{maxOutputTokens:1}});
    await app.inject({method:'PUT',url:'/api/admin/settings',headers:ah,payload:{maxOutputTokens:2048}});
    models=(await app.inject({method:'GET',url:`/api/admin/providers/${id}/models`,headers:ah})).json().models;assert.deepEqual(models[0].capabilities.verified,[]);
    await app.inject({method:'PUT',url:`/api/admin/providers/${id}/output-limit`,headers:ah,payload:{parameter:'max_completion_tokens'}});
    await app.inject({method:'PUT',url:`/api/admin/providers/${id}/output-limit`,headers:ah,payload:{parameter:'max_tokens'}});
    models=(await app.inject({method:'GET',url:`/api/admin/providers/${id}/models`,headers:ah})).json().models;assert.deepEqual(models[0].capabilities.verified,[]);
    await app.inject({method:'PUT',url:`/api/admin/providers/${id}/credential`,headers:ah,payload:{credential:'rotated'}});
    models=(await app.inject({method:'GET',url:`/api/admin/providers/${id}/models`,headers:ah})).json().models;assert.deepEqual(models[0].capabilities.verified,[]);
    await app.inject({method:'PUT',url:`/api/admin/providers/${id}/output-limit`,headers:ah,payload:{parameter:'none'}});
    assert.equal((await app.inject({method:'POST',url,headers:ah,payload:{confirm:true}})).statusCode,400);
  }finally{await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});


test('restored provider configuration and administrator roles cannot authorize old inference work',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const dir=mkdtempSync(join(tmpdir(),'watcher-inference-epoch-')),path=join(dir,'db.sqlite');let started,release,gate;
  const stream=async()=>{started();await gate;return Readable.from(['data: {"choices":[{"delta":{"content":"stale-fixture"}}]}\n\ndata: [DONE]\n\n']);};
  const db=openDatabase(path),other=openDatabase(path),app=buildApp(db,{providerStream:stream});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),cipher=encryptCredential('fixture','provider');
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Fixture','https://example.com/v1/chat/completions',cipher);
    db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    db.prepare('INSERT INTO provider_options VALUES(?,?)').run('provider','max_tokens');
    const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    for(const kind of ['check','chat'])for(const change of kind==='check'?['role','credential','endpoint','option','authentication','limit']:['credential','endpoint','option','authentication']){
      const ready=new Promise(resolve=>{started=resolve;});gate=new Promise(resolve=>{release=resolve;});
      const pending=app.inject({method:'POST',url:kind==='check'?'/api/admin/providers/provider/models/model/check':'/api/chat/completions',headers,payload:kind==='check'?{confirm:true}:{model:'model',messages:[{role:'user',content:'synthetic'}]}});await ready;
      other.exec('BEGIN IMMEDIATE');
      if(change==='role'){other.prepare("UPDATE users SET role='user' WHERE id=?").run(admin.id);other.prepare("UPDATE users SET role='admin' WHERE id=?").run(admin.id);}
      if(change==='credential'){other.prepare('UPDATE providers SET credential_ciphertext=? WHERE id=?').run('temporary','provider');other.prepare('UPDATE providers SET credential_ciphertext=? WHERE id=?').run(cipher,'provider');}
      if(change==='endpoint')other.exec("UPDATE providers SET endpoint='https://other.example/v1/chat/completions' WHERE id='provider'; UPDATE providers SET endpoint='https://example.com/v1/chat/completions' WHERE id='provider';");
      if(change==='option')other.exec("UPDATE provider_options SET output_limit_parameter='none' WHERE provider_id='provider'; UPDATE provider_options SET output_limit_parameter='max_tokens' WHERE provider_id='provider';");
      if(change==='authentication')other.exec("INSERT INTO provider_auth_options VALUES('provider','api-key'); DELETE FROM provider_auth_options WHERE provider_id='provider';");
      if(change==='limit')other.exec("INSERT INTO settings(key,value) VALUES('max_output_tokens','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value; DELETE FROM settings WHERE key='max_output_tokens';");
      other.exec('COMMIT');release();const response=await pending;
      assert.notEqual(response.statusCode,200,`${kind} ${change}`);assert.doesNotMatch(response.body,/stale-fixture/);assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);
    }
  }finally{release?.();await app.close();other.close();rmSync(dir,{recursive:true,force:true});if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});

test('large authorized model listings retain scoped declarations and current check evidence',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db);
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),ah=headers(admin.id),uh=headers(user.id),endpoint='https://example.com/v1/chat/completions',credential='private-fixture-ciphertext';
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Fixture',endpoint,credential);
    const insert=db.prepare('INSERT INTO models VALUES(?,?,?,1)');
    db.exec('BEGIN');for(let i=0;i<1101;i++)insert.run(`model-${i}`,'provider',`name-${i}`);db.exec('COMMIT');
    db.prepare('INSERT INTO model_restrictions VALUES(?)').run('model-1100');
    db.prepare('INSERT INTO model_capabilities VALUES(?,?)').run('model-0','chat');
    db.prepare('INSERT INTO model_capabilities VALUES(?,?)').run('model-1100','vision');
    const epoch=db.prepare('SELECT epoch FROM provider_security_epochs WHERE provider_id=?').get('provider').epoch;
    const fingerprint=(model,id)=>createHash('sha256').update(JSON.stringify(['chat-stream-v10','provider',model,endpoint,credential,0,'max_tokens','',epoch,db.prepare('SELECT epoch FROM model_security_epochs WHERE model_id=?').get(id).epoch,64,0])).digest('hex');
    const check=db.prepare('INSERT INTO model_checks VALUES(?,?,?)');check.run('model-0',fingerprint('name-0','model-0'),123);check.run('model-1','stale',124);check.run('model-1100',fingerprint('name-1100','model-1100'),125);
    const response=await app.inject({method:'GET',url:'/api/models',headers:uh});assert.equal(response.statusCode,200);assert.doesNotMatch(response.body,/private-fixture-ciphertext/);
    const models=response.json().models;assert.equal(models.length,1100);assert.equal(models.some(model=>model.id==='model-1100'),false);
    assert.deepEqual(models.find(model=>model.id==='model-0').capabilities,{declared:['chat'],verified:['streaming_chat'],checkedAt:123});
    assert.deepEqual(models.find(model=>model.id==='model-1').capabilities,{declared:[],verified:[],checkedAt:null});
    const adminModels=(await app.inject({method:'GET',url:'/api/admin/providers/provider/models',headers:ah})).json().models;
    assert.equal(adminModels.length,1101);assert.deepEqual(adminModels.find(model=>model.id==='model-1100').capabilities,{declared:['vision'],verified:['streaming_chat'],checkedAt:125});
  }finally{await app.close();}
});

test('model lists use one database snapshot when capabilities change concurrently',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-model-list-snapshot-')),path=join(dir,'db.sqlite');
  const db=openDatabase(path),other=openDatabase(path),app=buildApp(db);const originalPrepare=db.prepare.bind(db);
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'});
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Fixture','https://example.com/v1/chat/completions','');
    db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    db.prepare('INSERT INTO model_capabilities VALUES(?,?)').run('model','chat');
    for(const [url,actor] of [['/api/models',user.id],['/api/admin/providers/provider/models',admin.id]]){
      other.exec("DELETE FROM model_capabilities WHERE model_id='model'; INSERT INTO model_capabilities VALUES('model','chat');");
      let changed=false;
      db.prepare=function(sql){
        if(!changed&&sql.includes('FROM json_each(?) selected JOIN model_capabilities')){
          changed=true;other.exec("BEGIN IMMEDIATE; DELETE FROM model_capabilities WHERE model_id='model'; INSERT INTO model_capabilities VALUES('model','vision'); COMMIT;");
        }
        return originalPrepare(sql);
      };
      const initial=await app.inject({method:'GET',url,headers:headers(actor)});assert.equal(initial.statusCode,200);assert.equal(changed,true);
      assert.deepEqual(initial.json().models[0].capabilities.declared,['chat']);
      db.prepare=originalPrepare;
      const next=await app.inject({method:'GET',url,headers:headers(actor)});assert.equal(next.statusCode,200);assert.deepEqual(next.json().models[0].capabilities.declared,['vision']);
    }
  }finally{db.prepare=originalPrepare;await app.close();other.close();rmSync(dir,{recursive:true,force:true});}
});


test('a dispatched model check clears previous evidence, but quota rejection preserves it',async()=>{
  let fail=false,start,release;const started=new Promise(resolve=>{start=resolve;}),gate=new Promise(resolve=>{release=resolve;}),db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>{if(fail){start();await gate;throw new Error('private upstream failure');}return Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n']);}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Cloud','https://example.com/v1/chat/completions','');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    const request={method:'POST',url:'/api/admin/providers/provider/models/model/check',headers,payload:{confirm:true}},list=async()=>(await app.inject({method:'GET',url:'/api/admin/providers/provider/models',headers})).json().models[0].capabilities;
    assert.equal((await app.inject(request)).statusCode,200);assert.deepEqual((await list()).verified,['streaming_chat']);fail=true;
    const pending=app.inject(request);await started;assert.deepEqual((await list()).verified,[]);release();const failed=await pending;assert.equal(failed.statusCode,502);assert.doesNotMatch(failed.body,/private upstream failure/);assert.deepEqual((await list()).verified,[]);assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);
    fail=false;assert.equal((await app.inject(request)).statusCode,200);assert.deepEqual((await list()).verified,['streaming_chat']);db.prepare('INSERT INTO user_quotas(user_id,daily_request_limit) VALUES(?,3)').run(admin.id);
    assert.equal((await app.inject(request)).statusCode,429);assert.deepEqual((await list()).verified,['streaming_chat']);assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(admin.id).requests,3);
    const actions=db.prepare("SELECT action FROM audit_logs WHERE action LIKE 'model.check%' ORDER BY id").all().map(row=>row.action);assert.deepEqual(actions.map(action=>action.split(':')[0]),['model.check','model.check_passed','model.check','model.check_incomplete','model.check','model.check_passed']);for(let i=0;i<actions.length;i+=2)assert.equal(actions[i].split(':').slice(1).join(':'),actions[i+1].split(':').slice(1).join(':'));assert.ok(actions.every(action=>!action.includes('private upstream failure')));
  }finally{release();await app.close();}
});


test('only the newest started model check can record evidence across instances',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-check-order-')),path=join(dir,'db.sqlite'),db=openDatabase(path),other=openDatabase(path);let started,release,failNewer=true;
  const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;}),good=()=>Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n']);
  const first=buildApp(db,{providerStream:async()=>{started();await gate;return good();}}),second=buildApp(other,{providerStream:async()=>{if(failNewer)throw new Error('fixture failure');return good();}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Cloud','https://example.com/v1/chat/completions','');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    const request={method:'POST',url:'/api/admin/providers/provider/models/model/check',headers,payload:{confirm:true}};
    const older=first.inject(request);await ready;assert.equal((await second.inject(request)).statusCode,502);release();const stale=await older;assert.equal(stale.statusCode,409);assert.match(stale.json().error,/newer model check/);assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);
    failNewer=false;assert.equal((await second.inject(request)).statusCode,200);assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,1);
    const outcomes=db.prepare("SELECT action FROM audit_logs WHERE action GLOB 'model.check_*' ORDER BY id").all().map(row=>row.action.split(':')[0]);assert.deepEqual(outcomes,['model.check_incomplete','model.check_superseded','model.check_passed']);
  }finally{release();await first.close();await second.close();rmSync(dir,{recursive:true,force:true});}
});


test('model check evidence is not recorded when its success audit event fails',async()=>{
  const db=openDatabase(':memory:'),app=buildApp(db,{providerStream:async()=>Readable.from(['data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n'])});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Cloud','https://example.com/v1/chat/completions','');db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    db.exec("CREATE TRIGGER reject_check_success BEFORE INSERT ON audit_logs WHEN NEW.action LIKE 'model.check_passed:%' BEGIN SELECT RAISE(ABORT,'audit fixture failure'); END;");
    const response=await app.inject({method:'POST',url:'/api/admin/providers/provider/models/model/check',headers,payload:{confirm:true}});assert.equal(response.statusCode,502);assert.equal(db.prepare('SELECT count(*) AS n FROM model_checks').get().n,0);assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action LIKE 'model.check_incomplete:%'").get().n,1);
  }finally{await app.close();}
});
