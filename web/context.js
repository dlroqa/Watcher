// Send the newest contiguous suffix that fits the gateway limits, preserving local history.
/** @param {{role:string,content:string,status?:string}[]} messages
 * @param {{maxMessages?:number,maxJsonChars?:number,maxJsonBytes?:number|null}} [limits]
 */
export function selectContext(messages,{maxMessages=50,maxJsonChars=100000,maxJsonBytes=null}={}){
  if(!Number.isInteger(maxMessages)||maxMessages<1||maxMessages>50||!Number.isInteger(maxJsonChars)||maxJsonChars<256||maxJsonChars>100000)throw new Error('Invalid model context limits; refresh models.');
  if(maxJsonBytes!==null&&(!Number.isInteger(maxJsonBytes)||maxJsonBytes<1||maxJsonBytes>131072))throw new Error('Invalid model context limits; refresh models.');
  const encoder=maxJsonBytes===null?null:new TextEncoder();
  /** @type {{role:string,content:string}[]} */
  const selected=[];
  for(let i=messages.length-1;i>=0&&selected.length<maxMessages;i--){
    const message=messages[i];
    if(!message||!['user','assistant'].includes(message.role)||typeof message.content!=='string')break;
    const content=message.role==='assistant'&&message.status==='incomplete'?`${message.content}\n[Response was interrupted and is incomplete.]`:message.content;
    if(content.length>16000)break;
    const candidate=[{role:message.role,content},...selected];
    const serialized=JSON.stringify(candidate);
    if(serialized.length>maxJsonChars||(maxJsonBytes!==null&&encoder&&encoder.encode(serialized).length>maxJsonBytes))break;
    selected.unshift(candidate[0]);
  }
  if(!selected.length)throw new Error('The latest message is too large for the selected model context limit.');
  return {messages:selected,omitted:messages.length-selected.length};
}
