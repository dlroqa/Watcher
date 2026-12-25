import {request as httpRequest} from 'node:http';
import {lstatSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute} from 'node:path';
import {parseModelPage} from './model-discovery.mjs';

export const MAX_LOCAL_REQUEST_BYTES=131072;
// Reserve the largest supported output-limit field and value for browser selection.
export function maxLocalMessagesBytes(model){
  return MAX_LOCAL_REQUEST_BYTES-(Buffer.byteLength(JSON.stringify({model,messages:[],stream:true,max_completion_tokens:8192}))-2);
}

// The deployment operator supplies this path, never an API requester. Its
// private directory is the security boundary against replacing the socket.
export function createLocalInferenceTransport({socketPath,timeoutMs=30000,totalTimeoutMs=120000}){
  if(typeof socketPath!=='string'||!isAbsolute(socketPath)||socketPath.includes('\0')||!Number.isInteger(timeoutMs)||timeoutMs<1||!Number.isInteger(totalTimeoutMs)||totalTimeoutMs<1)throw new Error('Invalid local transport configuration');
  const directory=dirname(socketPath);
  function checkSocket(){
    const parent=lstatSync(directory),socket=lstatSync(socketPath),uid=process.getuid?.();
    if(uid===undefined||!parent.isDirectory()||parent.uid!==uid||(parent.mode&0o077)!==0||!socket.isSocket()||socket.uid!==uid||(socket.mode&0o022)!==0||realpathSync(socketPath)!==socketPath)throw new Error('Local inference socket is not protected');
  }
  async function localStream({body,signal}){
    const serialized=JSON.stringify(body);
    if(typeof serialized!=='string'||Buffer.byteLength(serialized)>MAX_LOCAL_REQUEST_BYTES)throw new Error('Local inference request exceeds limit');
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
  }
  // Optional discovery is restricted to the same operator-bound socket and
  // fixed route; it cannot be redirected to another service or URL.
  localStream.discover=async function({signal}={}){
    checkSocket();
    const controller=new AbortController(),cancel=()=>controller.abort(signal?.reason||new Error('Local discovery cancelled'));
    const timer=setTimeout(()=>controller.abort(new Error('Local discovery deadline exceeded')),Math.min(totalTimeoutMs,15000));
    if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
    try{
      const response=await new Promise((resolve,reject)=>{
        const req=httpRequest({socketPath,path:'/v1/models',method:'GET',agent:false,headers:{accept:'application/json'},signal:controller.signal},resolve);
        req.setTimeout(Math.min(timeoutMs,10000),()=>req.destroy(new Error('Local discovery timed out')));req.on('error',reject);req.end();
      });
      if(response.statusCode<200||response.statusCode>=300||!/^application\/json(?:\s*;|$)/i.test(response.headers['content-type']||'')){response.destroy();throw new Error('Local discovery unavailable');}
      let count=0,text='';const decoder=new TextDecoder('utf-8',{fatal:true});
      for await(const chunk of response){count+=chunk.length;if(count>262144){response.destroy();throw new Error('Local discovery response exceeds limit');}text+=decoder.decode(chunk,{stream:true});}
      return parseModelPage(text+decoder.decode());
    }finally{clearTimeout(timer);signal?.removeEventListener('abort',cancel);}
  };
  // Internal only: no caller-selected route, destination or credential.
  localStream.embed=async function({model,input,signal}={}){
    if(typeof model!=='string'||!model||model.length>256||/[\x00-\x1f\x7f]/.test(model)||typeof input!=='string'||!input||input.length>16000)throw new Error('Invalid local embedding request');
    const body=JSON.stringify({model,input});if(Buffer.byteLength(body)>65536)throw new Error('Local embedding request exceeds limit');
    checkSocket();const controller=new AbortController(),cancel=()=>controller.abort(signal?.reason||new Error('Local embedding cancelled'));
    const timer=setTimeout(()=>controller.abort(new Error('Local embedding deadline exceeded')),Math.min(totalTimeoutMs,30000));
    if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
    try{
      const response=await new Promise((resolve,reject)=>{
        const req=httpRequest({socketPath,path:'/v1/embeddings',method:'POST',agent:false,headers:{'content-type':'application/json',accept:'application/json'},signal:controller.signal},resolve);
        req.setTimeout(Math.min(timeoutMs,10000),()=>req.destroy(new Error('Local embedding timed out')));req.on('error',reject);req.end(body);
      });
      if(response.statusCode<200||response.statusCode>=300||!/^application\/json(?:\s*;|$)/i.test(response.headers['content-type']||'')){response.destroy();throw new Error('Local embedding unavailable');}
      let count=0,text='';const decoder=new TextDecoder('utf-8',{fatal:true});
      for await(const chunk of response){count+=chunk.length;if(count>262144){response.destroy();throw new Error('Local embedding response exceeds limit');}text+=decoder.decode(chunk,{stream:true});}
      let data;try{data=JSON.parse(text+decoder.decode());}catch{throw new Error('Invalid local embedding response');}
      const vector=data?.data?.[0]?.embedding;
      if(!Array.isArray(data?.data)||data.data.length!==1||data.data[0].index!==0||!Array.isArray(vector)||!vector.length||vector.length>4096||vector.some(x=>typeof x!=='number'||!Number.isFinite(x)||Math.abs(x)>1e6)||!vector.some(x=>x!==0))throw new Error('Invalid local embedding response');
      return vector;
    }finally{clearTimeout(timer);signal?.removeEventListener('abort',cancel);}
  };
  return localStream;
}
