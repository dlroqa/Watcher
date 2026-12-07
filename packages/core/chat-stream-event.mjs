// Shared validation keeps synthetic checks aligned with browser chat behavior.
// Never include upstream event content in an error message.
/** @param {string} data */
export function parseChatEvent(data){
  let parsed;try{parsed=JSON.parse(data);}catch{throw new Error('Provider sent an invalid stream event.');}
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Provider sent an invalid stream event.');
  if(parsed.error)throw new Error('Provider reported a stream error');
  const choice=parsed.choices?.[0],delta=choice?.delta,content=delta?.content;
  if(content!=null&&typeof content!=='string')throw new Error('Provider returned unsupported non-text content.');
  let issue=null;
  if((Array.isArray(delta?.tool_calls)&&delta.tool_calls.length)||delta?.function_call!=null||['tool_calls','function_call'].includes(choice?.finish_reason))issue='Provider requested a tool call; automatic tool execution is not available.';
  else if(choice?.finish_reason==='length')issue='Provider stopped at its output limit; the response is incomplete.';
  else if(choice?.finish_reason==='content_filter')issue='Provider filtered the response; it may be incomplete.';
  return {content,issue};
}
