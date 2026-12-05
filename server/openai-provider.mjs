// Provider-specific formatting is separate from the outbound transport and
// from gateway authorization, quota accounting, and response limits.
export function createOpenAIProvider(transport){
  if(typeof transport!=='function')throw new TypeError('Provider transport required');
  return Object.freeze({
    type:'openai-compatible',
    capabilities:Object.freeze({streaming:'declared',modelDiscovery:'unsupported',healthCheck:'unsupported'}),
    async stream({endpoint,credential,model,messages,outputLimitParameter,maxOutputTokens,signal}){
      if(!['max_tokens','max_completion_tokens','none'].includes(outputLimitParameter))throw new Error('Invalid output limit configuration');
      const body={model,messages,stream:true};
      if(outputLimitParameter!=='none')body[outputLimitParameter]=maxOutputTokens;
      return transport(endpoint,{credential,signal,body});
    }
  });
}
