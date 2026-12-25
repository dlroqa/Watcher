// Shared validation keeps synthetic checks aligned with browser chat behavior.
// Never include upstream event content in an error message.
/** @param {string} data */
export function parseChatEvent(data){
  let parsed;try{parsed=JSON.parse(data);}catch{throw new Error('Provider sent an invalid stream event.');}
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Provider sent an invalid stream event.');
  if(parsed.error)throw new Error('Provider reported a stream error');
  /** @param {unknown} value */
  const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
  if(parsed.choices===undefined){if(!object(parsed.usage))throw new Error('Provider sent an invalid stream event.');return {content:undefined,refusal:undefined,issue:null,hasChoice:false,finished:false};}
  if(!Array.isArray(parsed.choices))throw new Error('Provider sent an invalid stream event.');
  if(parsed.choices.length>1)throw new Error('Provider returned multiple choices; the response is incomplete.');
  const choice=parsed.choices[0];
  if(parsed.choices.length&&!object(choice))throw new Error('Provider sent an invalid stream event.');
  if(choice?.index!=null&&choice.index!==0)throw new Error('Provider returned an unexpected choice; the response is incomplete.');
  if(choice?.finish_reason!=null&&typeof choice.finish_reason!=='string')throw new Error('Provider sent an invalid stream event.');
  const delta=choice?.delta;
  if(delta!=null&&!object(delta))throw new Error('Provider sent an invalid stream event.');
  if(delta?.role!=null&&delta.role!=='assistant')throw new Error('Provider returned an unexpected role; the response is incomplete.');
  if(choice&&delta==null&&choice.finish_reason==null)throw new Error('Provider sent an invalid stream event.');
  if(delta?.tool_calls!=null&&!Array.isArray(delta.tool_calls))throw new Error('Provider sent an invalid stream event.');
  const content=delta?.content,refusal=delta?.refusal;
  if(content!=null&&typeof content!=='string')throw new Error('Provider returned unsupported non-text content.');
  if(refusal!=null&&typeof refusal!=='string')throw new Error('Provider returned unsupported non-text content.');
  if(content&&refusal)throw new Error('Provider sent an invalid stream event.');
  let issue=null;
  if((Array.isArray(delta?.tool_calls)&&delta.tool_calls.length)||delta?.function_call!=null||['tool_calls','function_call'].includes(choice?.finish_reason))issue='Provider requested a tool call; automatic tool execution is not available.';
  else if(choice?.finish_reason==='length')issue='Provider stopped at its output limit; the response is incomplete.';
  else if(choice?.finish_reason==='content_filter')issue='Provider filtered the response; it may be incomplete.';
  else if(choice?.finish_reason!=null&&choice.finish_reason!=='stop')issue='Provider stopped for an unrecognized reason; the response may be incomplete.';
  return {content,refusal,issue,hasChoice:!!choice,finished:choice?.finish_reason==='stop'};
}


// Usage-only events may follow a completed choice, but a choice must not resume.
export function createChatEventParser(){
  let finished=false;
  /** @param {string} data */
  return function parse(data){
    const event=parseChatEvent(data);
    if(finished&&event.hasChoice)throw new Error('Provider sent content after completion; the response is incomplete.');
    if(event.finished)finished=true;
    return event;
  };
}
