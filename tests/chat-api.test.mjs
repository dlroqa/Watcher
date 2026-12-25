import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

test('authenticated chat streams only configured models and enforces quotas',async()=>{
  process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const db=openDatabase(':memory:'); let sent;
  const app=buildApp(db,{providerStream:async(endpoint,options)=>{sent={endpoint,...options};return Readable.from(['data: hello\n\n','data: [DONE]\n\n']);}});
  try {
    const admin=await createUser(db,'admin','admin-password-long','admin'), user=await createUser(db,'user','user-password-long');
    const adminHeaders={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    assert.equal((await app.inject({method:'GET',url:'/api/usage'})).statusCode,401);
    let initial=await app.inject({method:'GET',url:'/api/usage',headers});
    assert.equal(initial.json().used,0);assert.equal(initial.json().limit,100);assert.match(initial.json().resetsAt,/T00:00:00.000Z$/);
    let response=await app.inject({method:'POST',url:'/api/admin/providers',headers:adminHeaders,payload:{name:'Example',endpoint:'https://example.com/v1/chat/completions',credential:'secret'}});
    const provider=response.json().provider.id;
    response=await app.inject({method:'POST',url:`/api/admin/providers/${provider}/models`,headers:adminHeaders,payload:{model:'model-a'}});
    const model=response.json().model.id;
    const capabilities=`/api/admin/providers/${provider}/models/${model}/capabilities`;
    assert.equal((await app.inject({method:'PUT',url:capabilities,headers,payload:{declared:['vision']}})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:capabilities,headers:adminHeaders,payload:{declared:['chat'],verified:['chat']}})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url:capabilities,headers:adminHeaders,payload:{declared:['chat','vision']}})).statusCode,200);
    assert.equal((await app.inject({method:'PUT',url:capabilities,headers:adminHeaders,payload:{declared:['unknown']}})).statusCode,400);
    assert.deepEqual((await app.inject({method:'GET',url:`/api/admin/providers/${provider}/models`,headers:adminHeaders})).json().models[0].capabilities,{declared:['chat','vision'],verified:[],checkedAt:null});
    assert.equal((await app.inject({method:'POST',url:`/api/admin/providers/${provider}/models`,headers:adminHeaders,payload:{model:'model-a'}})).statusCode,409);
    assert.equal((await app.inject({method:'GET',url:`/api/admin/providers/${provider}/models`,headers})).statusCode,403);
    assert.equal((await app.inject({method:'GET',url:`/api/admin/providers/${provider}/models`,headers:adminHeaders})).json().models[0].model_id,'model-a');
    const payload={model,messages:[{role:'user',content:'Hello'}]};
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload})).statusCode,404);
    await app.inject({method:'PATCH',url:`/api/admin/providers/${provider}`,headers:adminHeaders,payload:{enabled:true}});
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/providers/${provider}/models/${model}`,headers:adminHeaders,payload:{enabled:false}})).statusCode,200);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload})).statusCode,404);
    assert.equal((await app.inject({method:'PATCH',url:`/api/admin/providers/${provider}/models/${model}`,headers:adminHeaders,payload:{enabled:true}})).statusCode,200);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',payload})).statusCode,401);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers:{cookie:headers.cookie},payload})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload:{model,messages:[{role:'user',content:'x'.repeat(16001)}]}})).statusCode,400);
    response=await app.inject({method:'POST',url:'/api/chat/completions',headers,payload});
    assert.equal(response.statusCode,200); assert.match(response.body,/data: hello/);
    assert.equal((await app.inject({method:'GET',url:'/api/usage',headers})).json().used,1);
    assert.equal((await app.inject({method:'GET',url:'/api/usage',headers:adminHeaders})).json().used,0);
    assert.equal(sent.body.model,'model-a'); assert.equal(sent.credential,'secret');assert.equal(sent.body.max_tokens,2048);
    assert.equal((await app.inject({method:'PUT',url:'/api/admin/settings',headers,payload:{dailyRequestLimit:1}})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:'/api/admin/settings',headers:adminHeaders,payload:{dailyRequestLimit:0}})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url:'/api/admin/settings',headers:adminHeaders,payload:{maxOutputTokens:8193}})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url:'/api/admin/settings',headers:adminHeaders,payload:{maxOutputTokens:512}})).statusCode,200);
    assert.equal((await app.inject({method:'PUT',url:'/api/admin/settings',headers:adminHeaders,payload:{dailyRequestLimit:1}})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/settings',headers:adminHeaders})).json().dailyRequestLimit,1);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload})).statusCode,429);
    const quotaUrl=`/api/admin/users/${user.id}/quota`;
    assert.equal((await app.inject({method:'PUT',url:quotaUrl,headers,payload:{dailyRequestLimit:2}})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:quotaUrl,headers:adminHeaders,payload:{dailyRequestLimit:0}})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url:quotaUrl,headers:adminHeaders,payload:{dailyRequestLimit:2}})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:'/api/usage',headers})).json().limit,2);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload})).statusCode,200);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload})).statusCode,429);
    assert.equal((await app.inject({method:'PUT',url:quotaUrl,headers:adminHeaders,payload:{dailyRequestLimit:null}})).statusCode,200);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload})).statusCode,429);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers:adminHeaders,payload})).statusCode,200);
    assert.equal(sent.body.max_tokens,512);
    const optionUrl=`/api/admin/providers/${provider}/output-limit`;
    assert.equal((await app.inject({method:'PUT',url:optionUrl,headers,payload:{parameter:'none'}})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:optionUrl,headers:adminHeaders,payload:{parameter:'other'}})).statusCode,400);
    await app.inject({method:'PUT',url:`/api/admin/users/${admin.id}/quota`,headers:adminHeaders,payload:{dailyRequestLimit:3}});
    assert.equal((await app.inject({method:'PUT',url:optionUrl,headers:adminHeaders,payload:{parameter:'max_completion_tokens'}})).statusCode,200);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers:adminHeaders,payload})).statusCode,200);
    assert.equal(sent.body.max_completion_tokens,512);assert.equal(Object.hasOwn(sent.body,'max_tokens'),false);
    assert.equal((await app.inject({method:'PUT',url:optionUrl,headers:adminHeaders,payload:{parameter:'none'}})).statusCode,200);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers:adminHeaders,payload})).statusCode,200);
    assert.equal(Object.hasOwn(sent.body,'max_tokens'),false);assert.equal(Object.hasOwn(sent.body,'max_completion_tokens'),false);
  } finally {delete process.env.WATCHER_SECRET_KEY;await app.close();}
});


test('a silently closed provider stream terminates the response',async()=>{
  const db=openDatabase(':memory:');let upstream;
  const app=buildApp(db,{providerStream:async()=>{upstream=new Readable({read(){}});setImmediate(()=>{upstream.push('data: partial\n\n');setImmediate(()=>upstream.destroy());});return upstream;}});
  try{
    const user=await createUser(db,'stream-user','stream-password-long');
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('provider','Fixture','https://example.com/v1/chat/completions','');
    db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('model','provider','fixture');
    const headers={cookie:`watcher_session=${issueSession(db,user.id)}`,'x-watcher-request':'1'};
    let timeout;const finished=app.inject({method:'POST',url:'/api/chat/completions',headers,payload:{model:'model',messages:[{role:'user',content:'hello'}]}}).then(()=>true,()=>true);
    try{assert.equal(await Promise.race([finished,new Promise(resolve=>{timeout=setTimeout(()=>resolve(false),2000);})]),true);}finally{clearTimeout(timeout);upstream?.destroy();}
    assert.equal(upstream.destroyed,true);
  }finally{upstream?.destroy();await app.close();}
});
