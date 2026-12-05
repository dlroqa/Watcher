import {Readable} from 'node:stream';
import {openDatabase} from '../server/database.mjs';
import {createUser} from '../server/auth.mjs';
import {encryptCredential} from '../server/secrets.mjs';
import {buildApp} from '../server/index.mjs';
process.env.WATCHER_SECRET_KEY='12'.repeat(32);
const db=openDatabase(':memory:');
await createUser(db,'browseradmin','browser-test-password','admin');
await createUser(db,'browseruser','browser-test-password');
db.prepare('INSERT INTO providers VALUES(?,?,?,?,1)').run('test-provider','Test provider','https://example.com/v1/chat/completions',encryptCredential('test-key','test-provider'));
db.prepare('INSERT INTO models VALUES(?,?,?,1)').run('test-model','test-provider','test-model');
const mcpTransportFactory=()=>({request:async(message,{signal}={})=>{
  if(message.method==='tools/call'&&message.params.arguments.wait)await new Promise((resolve,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
  return {jsonrpc:'2.0',id:message.id,result:message.method==='tools/call'?{content:[{type:'text',text:'fixture result'}]}:message.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:{tools:[{name:'fixture_tool',inputSchema:{type:'object'}}]}};
},notify:async()=>{}});
const app=buildApp(db,{mcpTransportFactory,localInferenceSocket:'/tmp/watcher-browser-fixture/engine.sock',providerStream:async(_endpoint,{body})=>body.messages.at(-1).content==='Reload during stream'?Readable.from((async function*(){yield 'data: {"choices":[{"delta":{"content":"Saved while"}}]}\n\n';await new Promise(resolve=>setTimeout(resolve,100));yield 'data: {"choices":[{"delta":{"content":" streaming"}}]}\n\n';await new Promise(resolve=>setTimeout(resolve,10000));})()):body.messages.at(-1).content==='Follow up'?Readable.from([`data: ${JSON.stringify({choices:[{delta:{content:body.messages.some(message=>message.content.includes('[Response was interrupted and is incomplete.]'))?'Interruption noted':'Marker missing'}}]})}\n\n`,'data: [DONE]\n\n']):body.messages.at(-1).content==='Interrupted example'?Readable.from(['data: {"choices":[{"delta":{"content":"Partial response"}}]}\n\n']):Readable.from(['data: {"choices":[{"delta":{"content":"Hello from Watcher"}}]}\n\n','data: [DONE]\n\n'])});
await app.listen({host:'127.0.0.1',port:4179});
