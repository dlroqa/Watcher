import {request as httpsRequest} from 'node:https';
import {resolveProvider} from './outbound.mjs';

// An isolated, single-session transport. Never share one instance between actors.
// The transport does not authorize tools and is not registered with the application.
export function createMcpTransport(endpoint,{credential,timeoutMs=15000,maxResponseBytes=262144}={},dependencies={}){
  if(credential!==undefined&&(typeof credential!=='string'||!credential||/[\r\n]/.test(credential)))throw new Error('Invalid MCP credential');
  if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>30000||!Number.isInteger(maxResponseBytes)||maxResponseBytes<1||maxResponseBytes>1048576)throw new Error('Invalid MCP transport limits');
  let session,closed=false;
  async function post(message,{signal,protocolVersion}={},notification=false,terminate=false){
    const body=terminate?'':JSON.stringify(message);
    if(Buffer.byteLength(body)>65536)throw new Error('MCP request limit exceeded');
    const controller=new AbortController(),cancel=()=>controller.abort(signal?.reason||new Error('MCP request cancelled'));
    const timer=setTimeout(()=>controller.abort(new Error('MCP request deadline exceeded')),terminate?Math.min(timeoutMs,2000):timeoutMs);
    if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
    try{
      const {url,address}=await new Promise((resolve,reject)=>{
        const abort=()=>{controller.signal.removeEventListener('abort',abort);reject(controller.signal.reason);};
        if(controller.signal.aborted){abort();return;}
        controller.signal.addEventListener('abort',abort,{once:true});
        Promise.resolve().then(()=>(dependencies.resolveEndpoint||resolveProvider)(endpoint)).then(value=>{controller.signal.removeEventListener('abort',abort);resolve(value);},error=>{controller.signal.removeEventListener('abort',abort);reject(error);});
      });
      if(controller.signal.aborted)throw controller.signal.reason;
      const headers=terminate?{}:{'content-type':'application/json','accept':'application/json, text/event-stream'};
      if(credential)headers.authorization=`Bearer ${credential}`;
      if(session)headers['mcp-session-id']=session;
      if(protocolVersion)headers['mcp-protocol-version']=protocolVersion;
      const response=await new Promise((resolve,reject)=>{
        const req=httpsRequest(url,{method:terminate?'DELETE':'POST',agent:false,rejectUnauthorized:true,family:4,autoSelectFamily:false,...(dependencies.ca?{ca:dependencies.ca}:{}),headers,lookup:(_host,options,callback)=>options.all?callback(null,[{address,family:4}]):callback(null,address,4),signal:controller.signal},resolve);
        req.on('error',reject);req.end(terminate?undefined:body);
      });
      if(terminate){response.destroy();if((response.statusCode>=200&&response.statusCode<300)||response.statusCode===404||response.statusCode===405)return;throw new Error(`MCP server returned HTTP ${response.statusCode}`);}
      if(response.statusCode<200||response.statusCode>=300){response.destroy();throw new Error(`MCP server returned HTTP ${response.statusCode}`);}
      if(notification){if(response.statusCode!==202){response.destroy();throw new Error('Invalid MCP notification response');}for await(const chunk of response){if(chunk.length){response.destroy();throw new Error('Invalid MCP notification response');}}return;}
      const contentType=response.headers['content-type']||'';
      const isJson=/^application\/json(?:\s*;|$)/i.test(contentType),isSse=/^text\/event-stream(?:\s*;|$)/i.test(contentType);
      if(!isJson&&!isSse){response.destroy();throw new Error('Invalid MCP content type');}
      let count=0,text='',result;
      const decoder=new TextDecoder('utf-8',{fatal:true});
      for await(const chunk of response){
        count+=chunk.length;if(count>maxResponseBytes){response.destroy();throw new Error('MCP response limit exceeded');}
        text+=decoder.decode(chunk,{stream:true});
        if(isSse){
          // Normalize all SSE line endings, including CRLF split across chunks.
          let match;
          while((match=/\r\n\r\n|\n\n|\r\r|\r\n\n|\n\r\n/.exec(text))){
            const event=text.slice(0,match.index);text=text.slice(match.index+match[0].length);
            const data=event.split(/\r\n|\r|\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).replace(/^ /,'')).join('\n');
            if(!data)continue;
            let value;try{value=JSON.parse(data);}catch{throw new Error('Invalid MCP event');}
            if(value&&typeof value==='object'&&value.id===message.id&&('result' in value||'error' in value)){result=value;break;}
            if(value?.id!==undefined&&value?.method)throw new Error('MCP server requests are not supported');
          }
          if(result){response.destroy();break;}
        }
      }
      if(isJson){try{result=JSON.parse(text+decoder.decode());}catch{throw new Error('Invalid MCP JSON');}}
      if(!result)throw new Error('MCP response ended before result');
      if(message.method==='initialize'&&response.headers['mcp-session-id']!==undefined){
        const id=response.headers['mcp-session-id'];
        if(typeof id!=='string'||id.length>1024||!/^[\x21-\x7e]+$/.test(id))throw new Error('Invalid MCP session');
        session=id;
      }
      return result;
    }finally{clearTimeout(timer);signal?.removeEventListener('abort',cancel);}
  }
  return {
    request:(message,options)=>{if(closed)throw new Error('MCP transport closed');return post(message,options);},
    notify:(message,options)=>{if(closed)throw new Error('MCP transport closed');return post(message,options,true);},
    close:async()=>{if(closed)return;closed=true;if(!session)return;try{await post(null,{protocolVersion:'2025-11-25'},false,true);}finally{session=undefined;}}
  };
}
