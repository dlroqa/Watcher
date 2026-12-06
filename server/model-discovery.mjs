// Model lists are untrusted metadata. They never register or enable a model.
export function parseModelList(text){
  const result=JSON.parse(text);
  if(!result||!Array.isArray(result.data)||result.data.length>1000)throw new Error('Invalid model list');
  const names=new Set();
  for(const item of result.data){if(!item||typeof item.id!=='string'||!item.id.trim()||item.id.length>200||item.id!==item.id.trim())throw new Error('Invalid model list');names.add(item.id);if(names.size>100)throw new Error('Model limit exceeded');}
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
