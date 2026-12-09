import {ProviderError} from './provider-errors.mjs';

// Preserve provider-specific syntax while excluding controls that can hide or reorder displayed IDs.
export function validModelId(value){return typeof value==='string'&&value.length<=200&&value.isWellFormed()&&!!value.trim()&&!/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/.test(value);}

// Model lists are untrusted metadata. They never register or enable a model.
export function parseModelPage(text){
  let result;try{result=JSON.parse(text);}catch{throw new ProviderError('invalid_response');}
  if(!result||!Array.isArray(result.data)||result.data.length>1000||(result.has_more!==undefined&&typeof result.has_more!=='boolean'))throw new ProviderError('invalid_response');
  const names=new Set();
  for(const item of result.data){if(!item||!validModelId(item.id)||item.id!==item.id.trim())throw new ProviderError('invalid_response');names.add(item.id);}
  return {models:[...names],hasMore:result.has_more??null,nextAfter:result.has_more===true&&result.data.length?result.data.at(-1).id:null};
}
export function parseModelList(text){return parseModelPage(text).models;}

// A configured route must remain a path on the provider's existing origin.
// Reject URL parsing ambiguities, query strings, fragments, and dot segments.
export function validDiscoveryPath(path){
  if(typeof path!=='string'||path.length<1||path.length>1024||!path.startsWith('/')||path.startsWith('//')||/[\\?#\x00-\x20\x7f]/.test(path))return false;
  try{const base=new URL('https://example.invalid/'),target=new URL(path,base);return target.origin===base.origin&&target.pathname===path&&!target.search&&!target.hash;}catch{return false;}
}

// Default to the conventional path; an explicit path is administrator-managed.
export function modelDiscoveryEndpoint(endpoint,path=null){
  const url=new URL(endpoint);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)return null;
  if(path!==null){if(!validDiscoveryPath(path))throw new Error('Invalid discovery path');return new URL(path,url).href;}
  if(!url.pathname.endsWith('/chat/completions'))return null;
  url.pathname=url.pathname.slice(0,-'/chat/completions'.length)+'/models';
  return url.href;
}
