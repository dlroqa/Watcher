import {lookup} from 'node:dns/promises';
import {isIP,BlockList} from 'node:net';
import {request as httpsRequest} from 'node:https';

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

// Pin DNS resolution to the validated address. TLS still verifies the original hostname.
// Redirects are never followed and callers must handle every non-2xx response.
export async function openProviderStream(endpoint,{body,credential,signal,timeoutMs=30000,totalTimeoutMs=120000}={},dependencies={}) {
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
      const req=httpsRequest(url,{method:'POST',agent:false,family:4,autoSelectFamily:false,...(dependencies.ca?{ca:dependencies.ca}:{}),headers:{'content-type':'application/json','accept':'text/event-stream','authorization':`Bearer ${credential}`},lookup:(_host,options,callback)=>options.all?callback(null,[{address,family:4}]):callback(null,address,4),signal:controller.signal},response=>{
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
