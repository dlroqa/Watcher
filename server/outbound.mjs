import {lookup} from 'node:dns/promises';
import {isIP,BlockList} from 'node:net';
import {request as httpsRequest} from 'node:https';
import {parseModelPage,validModelId} from './model-discovery.mjs';
import {validHeaderCredential} from './header-credential.mjs';

// An intentionally conservative IPv4-only policy; IPv6-only providers are not yet supported.
const blocked=new BlockList();
for(const [address,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]]) blocked.addSubnet(address,prefix,'ipv4');
export function isPublicIPv4(address){return isIP(address)===4&&!blocked.check(address,'ipv4');}
export async function resolveProvider(endpoint,resolver=lookup) {
  const url=new URL(endpoint);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||isIP(url.hostname.replace(/^\[|\]$/g,''))) throw new Error('Invalid provider endpoint');
  const addresses=await resolver(url.hostname,{all:true,verbatim:true});
  const ipv4=addresses.filter(item=>item.family===4);
  if(!ipv4.length||ipv4.some(item=>!isPublicIPv4(item.address))) throw new Error('Provider resolves to a forbidden address');
  return {url,address:ipv4[0].address};
}

function providerAuthorization(credential,authMode){
  if(!['bearer','api-key','x-api-key'].includes(authMode))throw new Error('Invalid provider authentication mode');
  if(credential===undefined||credential===null)return {};
  if(!validHeaderCredential(credential))throw new Error('Invalid provider credential');
  return authMode==='bearer'?{authorization:`Bearer ${credential}`}:{[authMode]:credential};
}

// Same DNS pinning and TLS rules as chat; no redirect or response-body logging.
export async function openProviderModels(endpoint,{credential,authMode='bearer',signal,totalTimeoutMs=15000,after}={},dependencies={}){
  if(after!==undefined&&(!validModelId(after)||after!==after.trim()))throw new Error('Invalid model cursor');
  const controller=new AbortController(),cancel=()=>controller.abort(signal?.reason||new Error('Discovery cancelled'));
  const timer=setTimeout(()=>controller.abort(new Error('Discovery deadline exceeded')),totalTimeoutMs);
  if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
  try{
    const {url,address}=await new Promise((resolve,reject)=>{
      const abort=()=>{controller.signal.removeEventListener('abort',abort);reject(controller.signal.reason);};
      if(controller.signal.aborted){abort();return;}
      controller.signal.addEventListener('abort',abort,{once:true});
      Promise.resolve().then(()=>(dependencies.resolveEndpoint||resolveProvider)(endpoint)).then(value=>{controller.signal.removeEventListener('abort',abort);resolve(value);},error=>{controller.signal.removeEventListener('abort',abort);reject(error);});
    });
    if(controller.signal.aborted)throw controller.signal.reason;
    // Only this fixed parameter may be added after validating and resolving the base URL.
    if(after!==undefined)url.searchParams.set('after',after);
    const response=await new Promise((resolve,reject)=>{
      const req=httpsRequest(url,{method:'GET',agent:false,rejectUnauthorized:true,family:4,autoSelectFamily:false,...(dependencies.ca?{ca:dependencies.ca}:{}),headers:{accept:'application/json',...providerAuthorization(credential,authMode)},lookup:(_host,options,callback)=>options.all?callback(null,[{address,family:4}]):callback(null,address,4),signal:controller.signal},resolve);
      req.setTimeout(10000,()=>req.destroy(new Error('Discovery timed out')));req.on('error',reject);req.end();
    });
    if(response.statusCode<200||response.statusCode>=300||!/^application\/json(?:\s*;|$)/i.test(response.headers['content-type']||'')){response.destroy();throw new Error('Discovery unavailable');}
    let count=0,text='';const decoder=new TextDecoder('utf-8',{fatal:true});
    for await(const chunk of response){count+=chunk.length;if(count>262144){response.destroy();throw new Error('Discovery response exceeds limit');}text+=decoder.decode(chunk,{stream:true});}
    return parseModelPage(text+decoder.decode());
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',cancel);}
}

// Pin DNS resolution to the validated address. TLS still verifies the original hostname.
// Redirects are never followed and callers must handle every non-2xx response.
export async function openProviderStream(endpoint,{body,credential,authMode='bearer',signal,timeoutMs=30000,totalTimeoutMs=120000}={},dependencies={}) {
  const controller=new AbortController();
  const cancel=()=>controller.abort(signal?.reason||new Error('Provider request cancelled'));
  const timer=setTimeout(()=>controller.abort(new Error('Provider deadline exceeded')),totalTimeoutMs);
  const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',cancel);};
  if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
  try {
    const resolved=await new Promise((resolve,reject)=>{
      const abort=()=>{controller.signal.removeEventListener('abort',abort);reject(controller.signal.reason);};
      if(controller.signal.aborted){abort();return;}
      controller.signal.addEventListener('abort',abort,{once:true});
      Promise.resolve().then(()=>(dependencies.resolveEndpoint||resolveProvider)(endpoint)).then(value=>{controller.signal.removeEventListener('abort',abort);resolve(value);},error=>{controller.signal.removeEventListener('abort',abort);reject(error);});
    });
    const {url,address}=resolved;
    if(controller.signal.aborted)throw controller.signal.reason;
    return await new Promise((resolve,reject)=>{
      const req=httpsRequest(url,{method:'POST',agent:false,rejectUnauthorized:true,family:4,autoSelectFamily:false,...(dependencies.ca?{ca:dependencies.ca}:{}),headers:{'content-type':'application/json','accept':'text/event-stream',...providerAuthorization(credential,authMode)},lookup:(_host,options,callback)=>options.all?callback(null,[{address,family:4}]):callback(null,address,4),signal:controller.signal},response=>{
        response.once('close',cleanup);
        if(response.statusCode<200||response.statusCode>=300){response.destroy();reject(new Error(`Provider returned HTTP ${response.statusCode}`));return;}
        if(!/^text\/event-stream(?:\s*;|$)/i.test(response.headers['content-type']||'')){response.destroy();reject(new Error('Provider did not return an event stream'));return;}
        resolve(response);
      });
      req.setTimeout(timeoutMs,()=>req.destroy(new Error('Provider request timed out')));
      req.on('error',error=>{cleanup();reject(error);});
      req.end(JSON.stringify(body));
    });
  } catch(error){cleanup();throw error;}
}
