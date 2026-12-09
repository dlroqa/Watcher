import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {modelDiscoveryEndpoint,parseModelList,parseModelPage,validDiscoveryPath} from '../server/model-discovery.mjs';

test('cloud discovery is administrator initiated and scoped to the configured origin',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  let seen;const db=openDatabase(':memory:'),app=buildApp(db,{providerModels:async(endpoint,options)=>{seen={endpoint,...options};return parseModelPage(JSON.stringify({data:[{id:'fixture'}],has_more:true,next:'https://private.invalid/secret'}));}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),ah=headers(admin.id),uh=headers(user.id);
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers:ah,payload:{name:'Cloud',endpoint:'https://example.com/v1/chat/completions',credential:'private-key'}});const id=created.json().provider.id;
    const url=`/api/admin/providers/${id}/discover`;
    assert.equal((await app.inject({method:'POST',url,headers:uh})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url,headers:ah})).statusCode,503);
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers:ah,payload:{enabled:true}});
    const response=await app.inject({method:'POST',url,headers:ah});assert.equal(response.statusCode,200);assert.deepEqual({...response.json(),configEpoch:undefined},{models:['fixture'],hasMore:true,nextAfter:'fixture',configEpoch:undefined});assert.ok(Number.isSafeInteger(response.json().configEpoch));assert.ok(!response.body.includes('private.invalid'));
    assert.equal(seen.endpoint,'https://example.com/v1/models');assert.equal(seen.credential,'private-key');assert.ok(!response.body.includes('private-key'));
    const epoch=response.json().configEpoch;
    assert.equal((await app.inject({method:'POST',url,headers:uh,payload:{after:'fixture',expectedEpoch:epoch}})).statusCode,403);
    for(const payload of [{after:'bad\nvalue',expectedEpoch:epoch},{after:'fixture'},{after:'fixture',expectedEpoch:epoch,url:'https://internal.invalid'}])assert.equal((await app.inject({method:'POST',url,headers:ah,payload})).statusCode,400);
    assert.equal((await app.inject({method:'POST',url,headers:ah,payload:{after:'fixture?/&next=evil',expectedEpoch:epoch}})).statusCode,200);assert.equal(seen.after,'fixture?/&next=evil');
    await app.inject({method:'PUT',url:`/api/admin/providers/${id}/output-limit`,headers:ah,payload:{parameter:'none'}});
    assert.equal((await app.inject({method:'POST',url,headers:ah,payload:{after:'fixture',expectedEpoch:epoch}})).statusCode,409);
    assert.equal(db.prepare('SELECT count(*) AS n FROM models WHERE provider_id=?').get(id).n,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,0);
    assert.equal(modelDiscoveryEndpoint('https://example.com/custom'),null);
    assert.equal(modelDiscoveryEndpoint('https://example.com/v1/chat/completions?key=secret'),null);
  }finally{await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});

test('cloud discovery discards results when provider access changes',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  let start,release;const started=new Promise(resolve=>{start=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const db=openDatabase(':memory:'),app=buildApp(db,{providerModels:async()=>{start();await gate;return ['fixture'];}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{name:'Cloud',endpoint:'https://example.com/v1/chat/completions',credential:'private-key'}});const id=created.json().provider.id;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:true}});
    const pending=app.inject({method:'POST',url:`/api/admin/providers/${id}/discover`,headers});await started;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:false}});release();
    assert.equal((await pending).statusCode,403);assert.equal(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,0);
  }finally{release();await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});


test('malformed provider model lists return a sanitized error code',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const db=openDatabase(':memory:'),app=buildApp(db,{providerModels:async()=>parseModelList('{"private-key":')});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{name:'Cloud',endpoint:'https://example.com/v1/chat/completions',credential:'private-key'}});const id=created.json().provider.id;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:true}});
    const response=await app.inject({method:'POST',url:`/api/admin/providers/${id}/discover`,headers});
    assert.equal(response.statusCode,502);assert.equal(response.json().code,'provider_invalid_response');assert.doesNotMatch(response.body,/private-key/);
  }finally{await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});


test('administrator configures a same-origin discovery path for a nonstandard endpoint',async()=>{
  const previous=process.env.WATCHER_SECRET_KEY;process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');let seen;
  const db=openDatabase(':memory:'),app=buildApp(db,{providerModels:async(endpoint,options)=>{seen={endpoint,...options};return ['fixture'];}});
  try{
    const admin=await createUser(db,'admin','admin-password-long','admin'),user=await createUser(db,'user','user-password-long');
    const headers=id=>({cookie:`watcher_session=${issueSession(db,id)}`,'x-watcher-request':'1'}),ah=headers(admin.id),uh=headers(user.id);
    const created=await app.inject({method:'POST',url:'/api/admin/providers',headers:ah,payload:{name:'Cloud',endpoint:'https://example.com:8443/custom/chat',credential:'fixture-key'}}),id=created.json().provider.id,pathUrl=`/api/admin/providers/${id}/discovery-path`,discover=`/api/admin/providers/${id}/discover`;
    await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers:ah,payload:{enabled:true}});
    assert.equal((await app.inject({method:'POST',url:discover,headers:ah})).statusCode,501);
    assert.equal((await app.inject({method:'PUT',url:pathUrl,headers:uh,payload:{path:'/custom/models'}})).statusCode,403);
    for(const path of ['https://evil.example/models','//evil.example/models','/\\evil.example/models','/models?key=secret','/models#fragment','/a/../models','/space here','/bad\npath']){
      assert.equal(validDiscoveryPath(path),false,path);assert.equal((await app.inject({method:'PUT',url:pathUrl,headers:ah,payload:{path}})).statusCode,400,path);
    }
    assert.equal((await app.inject({method:'PUT',url:pathUrl,headers:ah,payload:{path:'/custom/models'}})).statusCode,200);
    assert.equal((await app.inject({method:'POST',url:discover,headers:ah})).statusCode,200);
    assert.equal(seen.endpoint,'https://example.com:8443/custom/models');assert.equal(seen.credential,'fixture-key');
    const listed=(await app.inject({method:'GET',url:'/api/admin/providers',headers:ah})).json().providers.find(item=>item.id===id);assert.equal(listed.discovery_path,'/custom/models');
    assert.equal((await app.inject({method:'PUT',url:pathUrl,headers:ah,payload:{path:null}})).statusCode,200);
    assert.equal((await app.inject({method:'POST',url:discover,headers:ah})).statusCode,501);
  }finally{await app.close();if(previous===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previous;}
});
