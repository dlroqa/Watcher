import {ProviderError} from './provider-errors.mjs';

// Preserve provider-specific syntax while excluding empty or control-bearing IDs.
export function validModelId(value){return typeof value==='string'&&value.length<=200&&!!value.trim()&&!/[\x00-\x1f\x7f-\x9f]/.test(value);}

// Model lists are untrusted metadata. They never register or enable a model.
export function parseModelList(text){
  let result;try{result=JSON.parse(text);}catch{throw new ProviderError('invalid_response');}
  if(!result||!Array.isArray(result.data)||result.data.length>1000)throw new ProviderError('invalid_response');
  const names=new Set();
  for(const item of result.data){if(!item||!validModelId(item.id)||item.id!==item.id.trim())throw new ProviderError('invalid_response');names.add(item.id);if(names.size>100)throw new ProviderError('invalid_response');}
  return [...names];
}

// Derive only a conventional same-origin route; nonstandard endpoints retain
// manual registration and are not probed using a guessed destination.
export function modelDiscoveryEndpoint(endpoint){
  const url=new URL(endpoint);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!url.pathname.endsWith('/chat/completions'))return null;
  url.pathname=url.pathname.slice(0,-'/chat/completions'.length)+'/models';
  return url.href;
}
