import {request as httpRequest} from 'node:http';
import {lstatSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute} from 'node:path';

// The deployment operator supplies this path, never an API requester. Its
// private directory is the security boundary against replacing the socket.
export function createLocalInferenceTransport({socketPath,timeoutMs=30000,totalTimeoutMs=120000}){
  if(typeof socketPath!=='string'||!isAbsolute(socketPath)||socketPath.includes('\0')||!Number.isInteger(timeoutMs)||timeoutMs<1||!Number.isInteger(totalTimeoutMs)||totalTimeoutMs<1)throw new Error('Invalid local transport configuration');
  const directory=dirname(socketPath);
  function checkSocket(){
    const parent=lstatSync(directory),socket=lstatSync(socketPath),uid=process.getuid?.();
    if(uid===undefined||!parent.isDirectory()||parent.uid!==uid||(parent.mode&0o077)!==0||!socket.isSocket()||socket.uid!==uid||(socket.mode&0o022)!==0||realpathSync(socketPath)!==socketPath)throw new Error('Local inference socket is not protected');
  }
  return async function localStream({body,signal}){
    const serialized=JSON.stringify(body);
    if(typeof serialized!=='string'||Buffer.byteLength(serialized)>131072)throw new Error('Local inference request exceeds limit');
    checkSocket();
    const controller=new AbortController(),cancel=()=>controller.abort(signal?.reason||new Error('Local request cancelled'));
    const timer=setTimeout(()=>controller.abort(new Error('Local inference deadline exceeded')),totalTimeoutMs);
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',cancel);};
    if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
    try{
      return await new Promise((resolve,reject)=>{
        const req=httpRequest({socketPath,path:'/v1/chat/completions',method:'POST',agent:false,headers:{'content-type':'application/json','accept':'text/event-stream'},signal:controller.signal},response=>{
          response.once('close',cleanup);
          if(response.statusCode<200||response.statusCode>=300){response.destroy();reject(new Error('Local inference returned an error'));return;}
          if(!/^text\/event-stream(?:\s*;|$)/i.test(response.headers['content-type']||'')){response.destroy();reject(new Error('Local inference returned an invalid stream'));return;}
          resolve(response);
        });
        req.setTimeout(timeoutMs,()=>req.destroy(new Error('Local inference timed out')));
        req.on('error',error=>{cleanup();reject(error);});
        req.end(serialized);
      });
    }catch(error){cleanup();throw error;}
  };
}
