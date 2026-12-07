/** @param {ReadableStream<Uint8Array>} stream
 * @param {(text:string)=>void|Promise<void>} onText
 */
export async function readChatStream(stream,onText){
  const reader=stream.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
  let pending='',answer='',complete=false,dataLines=[];
  try {
    while(!complete){
      const {value,done}=await reader.read();
      try{pending+=decoder.decode(value||new Uint8Array(),{stream:!done});}catch{throw new Error('Provider sent invalid UTF-8 in the stream.');}
      while(true){
        const index=pending.search(/[\r\n]/);
        if(index<0||(!done&&pending[index]==='\r'&&index===pending.length-1))break;
        const line=pending.slice(0,index),length=pending[index]==='\r'&&pending[index+1]==='\n'?2:1;
        pending=pending.slice(index+length);
        if(line){if(line==='data')dataLines.push('');else if(line.startsWith('data:'))dataLines.push(line.slice(5).replace(/^ /,''));continue;}
        if(!dataLines.length)continue;
        const data=dataLines.join('\n');dataLines=[];
        if(!data)continue;
        if(data==='[DONE]'){complete=true;break;}
        let parsed;try{parsed=JSON.parse(data);}catch{throw new Error('Provider sent an invalid stream event.');}
        if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Provider sent an invalid stream event.');
        if(parsed.error)throw new Error('Provider reported a stream error');
        const content=parsed.choices?.[0]?.delta?.content;
        if(content!=null&&typeof content!=='string')throw new Error('Provider returned unsupported non-text content.');
        if(typeof content==='string'){answer+=content;await onText(answer);}
      }
      if(done)break;
    }
    if(!complete)throw new Error('The response ended before completion.');
    return answer;
  } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
}
