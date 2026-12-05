import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {encryptCredential} from '../server/secrets.mjs';
import {buildApp} from '../server/index.mjs';
import {readChatStream} from '../web/stream.js';

// Sends only a fixed synthetic prompt. Do not log credentials, response bodies, or endpoint URLs.
export async function runLiveProviderSmoke({endpoint,model,apiKey,outputLimitParameter='max_tokens'},options={}){
  if(typeof endpoint!=='string'||typeof model!=='string'||!model.trim()||model.length>200||typeof apiKey!=='string'||!apiKey||apiKey.length>4096)throw new Error('Missing or invalid provider configuration');
  if(!['max_tokens','max_completion_tokens'].includes(outputLimitParameter))throw new Error('Invalid output limit parameter');
  let url;try{url=new URL(endpoint);}catch{throw new Error('Invalid provider endpoint');}
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw new Error('Invalid provider endpoint');
  const previousKey=process.env.WATCHER_SECRET_KEY;
  process.env.WATCHER_SECRET_KEY=randomBytes(32).toString('hex');
  const db=openDatabase(':memory:');let app;
  try {
    app=buildApp(db,options);
    const user=await createUser(db,'smoketest','temporary-test-password');
    const cookie=`watcher_session=${issueSession(db,user.id)}`;
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('live-provider','Smoke test',url.href,encryptCredential(apiKey,'live-provider'));
    db.prepare('INSERT INTO provider_options(provider_id,output_limit_parameter) VALUES(?,?)').run('live-provider',outputLimitParameter);
    db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('live-model','live-provider',model.trim());
    db.prepare("INSERT INTO settings(key,value) VALUES('max_output_tokens','64')").run();
    const response=await app.inject({method:'POST',url:'/api/chat/completions',headers:{cookie,'x-watcher-request':'1'},payload:{model:'live-model',messages:[{role:'user',content:'Reply with the word READY.'}]}});
    if(response.statusCode!==200)throw new Error(`Gateway returned HTTP ${response.statusCode}`);
    let content='';
    await readChatStream(new Response(response.rawPayload).body,text=>{content=text;});
    if(!content.trim())throw new Error('Provider returned no text');
  } finally {
    if(app)await app.close();else db.close();
    if(previousKey===undefined)delete process.env.WATCHER_SECRET_KEY;else process.env.WATCHER_SECRET_KEY=previousKey;
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{await runLiveProviderSmoke({endpoint:process.env.WATCHER_LIVE_ENDPOINT,model:process.env.WATCHER_LIVE_MODEL,apiKey:process.env.WATCHER_LIVE_API_KEY,outputLimitParameter:process.env.WATCHER_LIVE_OUTPUT_LIMIT_PARAMETER||'max_tokens'});console.log('Live provider smoke test passed.');}
  catch{console.error('Live provider smoke test failed. Check provider configuration, compatibility and account access.');process.exitCode=1;}
}
