// Optional CI-only compatibility check: a synthetic prompt and ephemeral DB.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {createLocalEngineProxy} from '../server/local-engine-proxy.mjs';
import {createLocalInferenceTransport} from '../server/local-inference-transport.mjs';
import {checkSyntheticStream} from '../server/provider-check.mjs';

const directory=mkdtempSync(join(tmpdir(),'watcher-real-engine-')),socketPath=join(directory,'engine.sock');
const proxy=createLocalEngineProxy({socketPath,port:Number(process.env.ENGINE_PORT)});let app;
try{
  await proxy.listen();const db=openDatabase(':memory:');app=buildApp(db,{localInferenceSocket:socketPath});
  const admin=await createUser(db,'fixture-admin','synthetic-password-long','admin');
  const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
  const created=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{type:'local-socket',name:'Fixture'}});assert.equal(created.statusCode,201);
  const id=created.json().provider.id;
  assert.equal((await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:true}})).statusCode,200);
  const discovery=await app.inject({method:'POST',url:`/api/admin/providers/${id}/discover`,headers});assert.equal(discovery.statusCode,200);assert.ok(discovery.json().models.includes(process.env.ENGINE_MODEL));
  const registration=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models`,headers,payload:{model:process.env.ENGINE_MODEL}});assert.equal(registration.statusCode,201);
  const model=registration.json().model.id;
  const checked=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models/${model}/check`,headers,payload:{confirm:true}});
  if(checked.statusCode!==200){
    // A second synthetic request supplies a sanitized category for CI debugging;
    // neither the generated text nor raw engine errors are printed.
    try{const transport=createLocalInferenceTransport({socketPath});const stream=await transport({body:{model:process.env.ENGINE_MODEL,messages:[{role:'user',content:'Reply with the word READY.'}],stream:true,max_tokens:64}});await checkSyntheticStream(stream);console.error('Diagnostic: synthetic retry completed.');}
    catch(error){const allowed=['Provider stopped at its output limit; the response is incomplete.','Provider filtered the response; it may be incomplete.','Provider requested a tool call; automatic tool execution is not available.','Provider returned unsupported non-text content.','Provider sent an invalid stream event.','Provider did not complete a text stream'];console.error('Diagnostic:',allowed.includes(error.message)?error.message:'other failure');}
  }
  assert.equal(checked.statusCode,200);
  assert.equal(checked.json().capability,'streaming_chat');console.log('Real local engine discovery and synthetic streaming check passed.');
}finally{if(app)await app.close();proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));rmSync(directory,{recursive:true,force:true});}
