/** @param {ReadableStream<Uint8Array>} stream
 * @param {(text:string)=>void|Promise<void>} onText
 */
export async function readChatStream(stream,onText){
  const reader=stream.getReader(),decoder=new TextDecoder();
  let pending='',answer='',complete=false;
  try {
    while(!complete){
      const {value,done}=await reader.read();
      pending+=decoder.decode(value||new Uint8Array(),{stream:!done});
      const events=pending.split(/\r?\n\r?\n/);pending=events.pop()??'';
      for(const event of events){
        const data=event.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).replace(/^ /,'')).join('\n');
        if(!data)continue;
        if(data==='[DONE]'){complete=true;break;}
        const parsed=JSON.parse(data);
        if(parsed.error)throw new Error('Provider reported a stream error');
        const content=parsed.choices?.[0]?.delta?.content;
        if(typeof content==='string'){answer+=content;await onText(answer);}
      }
      if(done)break;
    }
    if(!complete)throw new Error('The response ended before completion.');
    return answer;
  } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
}
