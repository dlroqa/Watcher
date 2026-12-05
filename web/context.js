// Send the newest contiguous suffix that fits the gateway limits, preserving local history.
/** @param {{role:string,content:string,status?:string}[]} messages */
export function selectContext(messages){
  /** @type {{role:string,content:string}[]} */
  const selected=[];
  for(let i=messages.length-1;i>=0&&selected.length<50;i--){
    const message=messages[i];
    if(!message||!['user','assistant'].includes(message.role)||typeof message.content!=='string')break;
    const content=message.role==='assistant'&&message.status==='incomplete'?`${message.content}\n[Response was interrupted and is incomplete.]`:message.content;
    if(content.length>16000)break;
    const candidate=[{role:message.role,content},...selected];
    if(JSON.stringify(candidate).length>100000)break;
    selected.unshift(candidate[0]);
  }
  if(!selected.length)throw new Error('The latest message is too large to send.');
  return {messages:selected,omitted:messages.length-selected.length};
}
