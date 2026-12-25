import {isIP} from 'node:net';
import {modelDiscoveryEndpoint} from './model-discovery.mjs';
import {ProviderError,providerFailure} from './provider-errors.mjs';
import {checkSyntheticStream} from './provider-check.mjs';

// Names are displayed in administrative review and may be shared with users.
function validName(name){return typeof name==='string'&&name.length<=100&&name.isWellFormed()&&!!name.trim()&&!/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u.test(name);}

export function validateProviderDetails(name,endpoint){
  if(!validName(name)||typeof endpoint!=='string'||endpoint.length>2048)throw new Error('Invalid provider');
  let url;try{url=new URL(endpoint);}catch{throw new Error('Invalid endpoint');}
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||isIP(url.hostname.replace(/^\[|\]$/g,'')))throw new Error('Endpoint must be an HTTPS hostname URL without credentials, query or fragment');
  return {name:name.trim(),endpoint:url.href};
}
export function validateLocalDetails(body){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['type','name'].includes(k))||body.type!=='local-socket'||!validName(body.name))throw new Error('Invalid local provider');
  return {name:body.name.trim()};
}

export function formatChatRequest({model,messages,outputLimitParameter,maxOutputTokens}){
  if(!['max_tokens','max_completion_tokens','none'].includes(outputLimitParameter))throw new Error('Invalid output limit configuration');
  const body={model,messages,stream:true};
  if(outputLimitParameter!=='none')body[outputLimitParameter]=maxOutputTokens;
  return body;
}
// Preserve compatibility with trusted transport fixtures that return legacy lists.
function modelPage(result){return Array.isArray(result)?{models:result,hasMore:null,nextAfter:null}:result;}

// Adapters format protocol requests; the gateway owns authorization, model
// registration, quota accounting, checks, and response limits.
export function createOpenAIProvider(transport,{discover}={}){
  if(typeof transport!=='function')throw new TypeError('Provider transport required');
  return Object.freeze({
    type:'openai-compatible',
    capabilities:Object.freeze({streaming:'declared',modelDiscovery:'declared',healthCheck:'declared'}),
    validateConfiguration:({name,endpoint})=>validateProviderDetails(name,endpoint),
    discoveryEndpoint:modelDiscoveryEndpoint,
    async discover({endpoint,credential,authMode='bearer',signal,discoveryPath=null,after}){
      const target=modelDiscoveryEndpoint(endpoint,discoveryPath);
      if(!target||typeof discover!=='function')throw new ProviderError('unsupported');
      try{return modelPage(await discover(target,{credential,authMode,signal,...(after!==undefined?{after}:{})}));}catch(error){throw providerFailure(signal,error);}
    },
    async stream({endpoint,credential,authMode='bearer',model,messages,outputLimitParameter,maxOutputTokens,signal}){
      const body=formatChatRequest({model,messages,outputLimitParameter,maxOutputTokens});
      try{return await transport(endpoint,{credential,authMode,signal,body});}catch(error){throw providerFailure(signal,error);}
    },
    async check(request){const stream=await this.stream(request);try{await checkSyntheticStream(stream,request.signal);}catch(error){throw providerFailure(request.signal,error);}}
  });
}

export function createLocalProvider(transport){
  if(typeof transport!=='function'||typeof transport.discover!=='function')throw new TypeError('Local transport required');
  const formatted=createOpenAIProvider((_endpoint,{body,signal})=>transport({body,signal}));
  return Object.freeze({
    type:'local-socket',capabilities:formatted.capabilities,validateConfiguration:validateLocalDetails,
    async discover({signal}){try{return modelPage(await transport.discover({signal}));}catch(error){throw providerFailure(signal,error);}},
    async stream({model,messages,outputLimitParameter,maxOutputTokens,signal}){return formatted.stream({model,messages,outputLimitParameter,maxOutputTokens,signal});},
    async check({model,messages,outputLimitParameter,maxOutputTokens,signal}){return formatted.check({model,messages,outputLimitParameter,maxOutputTokens,signal});}
  });
}
