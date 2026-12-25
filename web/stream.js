import {createChatEventParser} from '../packages/core/chat-stream-event.mjs';

/** @param {ReadableStream<Uint8Array>} stream
 * @param {(text:string)=>void|Promise<void>} onText
 */
export async function readChatStream(stream,onText){
  const reader=stream.getReader(),decoder=new TextDecoder('utf-8',{fatal:true}),parseChatEvent=createChatEventParser();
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
        const {content,refusal,issue}=parseChatEvent(data);
        if(typeof content==='string'){answer+=content;await onText(answer);}
        if(typeof refusal==='string'&&refusal){answer+=refusal;await onText(answer);}
        if(issue)throw new Error(issue);
      }
      if(done)break;
    }
    if(!complete)throw new Error('The response ended before completion.');
    if(!answer.length)throw new Error('Provider returned no text.');
    return answer;
  } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
}
