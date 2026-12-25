import {createServer,request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {isIP} from 'node:net';
import {lstatSync,realpathSync,chmodSync,readFileSync} from 'node:fs';
import {dirname,isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Transform} from 'node:stream';
import {validHeaderCredential} from './header-credential.mjs';

// Operator-run bridge: the socket is the access boundary, and the destination
// and permitted routes are fixed at startup. Never bind this server to TCP.
function isPrivateIPv4(address){
  if(isIP(address)!==4)return false;
  const [a,b]=address.split('.').map(Number);
  return a===10||(a===172&&b>=16&&b<=31)||(a===192&&b===168);
}
export function createLocalEngineProxy({socketPath,port,timeoutMs=120000,privateTarget,enableEmbeddings=false},dependencies={}){
  if(typeof socketPath!=='string'||!isAbsolute(socketPath)||socketPath.includes('\0')||!Number.isInteger(port)||port<1||port>65535||!Number.isInteger(timeoutMs)||timeoutMs<1)throw new Error('Invalid local proxy configuration');
  const directory=dirname(socketPath),parent=lstatSync(directory),uid=process.getuid?.();
  if(uid===undefined||!parent.isDirectory()||parent.uid!==uid||(parent.mode&0o077)!==0||realpathSync(directory)!==directory)throw new Error('Local proxy directory is not protected');
  const testAddress=dependencies.testAddress;
  if(privateTarget){
    const {address,serverName,ca,token}=privateTarget;
    if(!isPrivateIPv4(address)||typeof serverName!=='string'||serverName.length>253||!serverName||isIP(serverName)||!/^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(serverName)||(!Buffer.isBuffer(ca)&&typeof ca!=='string')||!ca.length||Buffer.byteLength(ca)>65536||(token!==undefined&&!validHeaderCredential(token)))throw new Error('Invalid private engine configuration');
    privateTarget=Object.freeze({address,serverName,ca:Buffer.isBuffer(ca)?Buffer.from(ca):ca,token});
  }
  let active=0;const maxConcurrent=2;
  const server=createServer(async(req,res)=>{
    const discovery=req.method==='GET'&&req.url==='/v1/models',chat=req.method==='POST'&&req.url==='/v1/chat/completions',embedding=enableEmbeddings===true&&req.method==='POST'&&req.url==='/v1/embeddings';
    if((!discovery&&!chat&&!embedding)||req.headers.authorization||req.headers.cookie){res.writeHead(403);res.end();return;}
    if(active>=maxConcurrent){req.resume();res.writeHead(429);res.end();return;}
    active++;
    const controller=new AbortController(),deadline=setTimeout(()=>{controller.abort();req.destroy();},timeoutMs);
    let upstream,bounded;
    const cancel=()=>{if(!res.writableFinished)controller.abort();};
    res.once('close',cancel);req.once('aborted',cancel);
    let cleaned=false;const cleanup=()=>{if(cleaned)return;cleaned=true;active--;clearTimeout(deadline);res.removeListener('close',cancel);res.removeListener('close',cleanup);res.removeListener('finish',cleanup);req.removeListener('aborted',cancel);};
    res.once('close',cleanup);res.once('finish',cleanup);
    try{
      let size=0;const chunks=[];
      for await(const chunk of req){size+=chunk.length;if(size>131072)throw new Error('Request limit');chunks.push(chunk);}
      if(controller.signal.aborted)throw new Error('Cancelled');
      upstream=await new Promise((resolve,reject)=>{
        const headers=chat?{'content-type':'application/json','accept':'text/event-stream'}:embedding?{'content-type':'application/json',accept:'application/json'}:{accept:'application/json'};
        if(privateTarget?.token)headers.authorization=`Bearer ${privateTarget.token}`;
        const destination=privateTarget?{hostname:privateTarget.serverName,servername:privateTarget.serverName,ca:privateTarget.ca,rejectUnauthorized:true,family:4,autoSelectFamily:false,lookup:(_host,options,callback)=>{const address=testAddress||privateTarget.address;return options.all?callback(null,[{address,family:4}]):callback(null,address,4);}}:{hostname:'127.0.0.1'};
        const outgoing=(privateTarget?httpsRequest:httpRequest)({...destination,port,path:req.url,method:req.method,agent:false,headers,signal:controller.signal},resolve);
        outgoing.on('error',reject);outgoing.end(chat||embedding?Buffer.concat(chunks):undefined);
      });
      const contentType=upstream.headers['content-type']||'',valid=discovery||embedding?/^application\/json(?:\s*;|$)/i.test(contentType):/^text\/event-stream(?:\s*;|$)/i.test(contentType);
      if(upstream.statusCode<200||upstream.statusCode>=300||!valid){upstream.destroy();throw new Error('Engine unavailable');}
      let bytes=0;const limit=discovery||embedding?262144:2097152;
      bounded=new Transform({transform(chunk,_encoding,done){bytes+=chunk.length;if(bytes>limit)done(new Error('Response limit'));else done(null,chunk);}});
      upstream.on('error',error=>bounded.destroy(error));bounded.on('error',()=>res.destroy());
      const prematureClose=()=>{if(!upstream.readableEnded)bounded.destroy(new Error('Engine response closed unexpectedly'));};
      upstream.once('close',prematureClose);
      bounded.once('close',()=>{upstream.removeListener('close',prematureClose);controller.abort();upstream.destroy();});
      res.writeHead(200,{'content-type':contentType,'cache-control':'no-store'});upstream.pipe(bounded).pipe(res);if(upstream.destroyed&&!upstream.readableEnded)queueMicrotask(prematureClose);
    }catch{cleanup();controller.abort();upstream?.destroy();bounded?.destroy();if(!res.headersSent){res.writeHead(502);res.end();}else res.destroy();}
  });
  server.requestTimeout=Math.min(timeoutMs,30000);
  return {server,listen:()=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,()=>{server.removeListener('error',reject);try{chmodSync(socketPath,0o600);resolve();}catch(error){server.close();reject(error);}});})};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const port=Number(process.env.WATCHER_LOCAL_ENGINE_PORT),socketPath=process.env.WATCHER_LOCAL_INFERENCE_SOCKET,mode=process.env.WATCHER_ENGINE_MODE||'loopback';
    if(!['loopback','private-https'].includes(mode))throw new Error('Invalid engine mode');
    let privateTarget;
    if(mode==='private-https')privateTarget={address:process.env.WATCHER_PRIVATE_ENGINE_IP,serverName:process.env.WATCHER_PRIVATE_ENGINE_TLS_NAME,ca:readFileSync(process.env.WATCHER_PRIVATE_ENGINE_CA_FILE),token:process.env.WATCHER_PRIVATE_ENGINE_TOKEN||undefined};
    const proxy=createLocalEngineProxy({socketPath,port,privateTarget,enableEmbeddings:process.env.WATCHER_ENABLE_LOCAL_EMBEDDINGS==='1'});await proxy.listen();console.log('Local inference proxy listening on its protected socket.');
  }catch(error){console.error(`Local inference proxy failed: ${error.message}`);process.exitCode=1;}
}
