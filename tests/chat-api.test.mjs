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
    let response=await app.inject({method:'POST',url:'/api/admin/providers',headers:adminHeaders,payload:{name:'Example',endpoint:'https://example.com/v1/chat/completions',credential:'secret'}});
    const provider=response.json().provider.id;
    response=await app.inject({method:'POST',url:`/api/admin/providers/${provider}/models`,headers:adminHeaders,payload:{model:'model-a'}});
    const model=response.json().model.id;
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
    assert.equal(sent.body.model,'model-a'); assert.equal(sent.credential,'secret');assert.equal(sent.body.max_tokens,2048);
    assert.equal((await app.inject({method:'PUT',url:'/api/admin/settings',headers,payload:{dailyRequestLimit:1}})).statusCode,403);
    assert.equal((await app.inject({method:'PUT',url:'/api/admin/settings',headers:adminHeaders,payload:{dailyRequestLimit:0}})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url:'/api/admin/settings',headers:adminHeaders,payload:{maxOutputTokens:8193}})).statusCode,400);
    assert.equal((await app.inject({method:'PUT',url:'/api/admin/settings',headers:adminHeaders,payload:{maxOutputTokens:512}})).statusCode,200);
    assert.equal((await app.inject({method:'PUT',url:'/api/admin/settings',headers:adminHeaders,payload:{dailyRequestLimit:1}})).statusCode,200);
    assert.equal((await app.inject({method:'GET',url:'/api/admin/settings',headers:adminHeaders})).json().dailyRequestLimit,1);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers,payload})).statusCode,429);
    assert.equal((await app.inject({method:'POST',url:'/api/chat/completions',headers:adminHeaders,payload})).statusCode,200);
    assert.equal(sent.body.max_tokens,512);
  } finally {delete process.env.WATCHER_SECRET_KEY;await app.close();}
});
