import {createChatEventParser} from '../packages/core/chat-stream-event.mjs';

// A bounded synthetic stream check. Never return or log provider output.
export async function checkSyntheticStream(stream,signal){
  let bytes=0,pending='',dataLines=[],sawText=false,done=false;
  const decoder=new TextDecoder('utf-8',{fatal:true}),parseChatEvent=createChatEventParser();
  function parse(final=false){
    while(true){
      const index=pending.search(/[\r\n]/);if(index<0||(!final&&pending[index]==='\r'&&index===pending.length-1))break;
      const line=pending.slice(0,index),length=pending[index]==='\r'&&pending[index+1]==='\n'?2:1;pending=pending.slice(index+length);
      if(line){if(line==='data')dataLines.push('');else if(line.startsWith('data:'))dataLines.push(line.slice(5).replace(/^ /,''));continue;}
      if(!dataLines.length)continue;
      const data=dataLines.join('\n');dataLines=[];if(!data)continue;
      if(data==='[DONE]'){done=true;break;}
      const {content,refusal,issue}=parseChatEvent(data);if(issue)throw new Error(issue);
      if(refusal)throw new Error('Provider refused the synthetic check');
      if(typeof content==='string'&&content.trim().length)sawText=true;
    }
  }
  try{
    for await(const chunk of stream){
      if(signal?.aborted)throw new Error('Check cancelled');
      const data=typeof chunk==='string'?Buffer.from(chunk):chunk;
      bytes+=data.length;if(bytes>262144)throw new Error('Check response limit exceeded');
      pending+=decoder.decode(data,{stream:true});
      parse();
      if(done)break;
    }
    if(!done){pending+=decoder.decode();parse(true);}
    if(!done||!sawText)throw new Error('Provider did not complete a text stream');
  }finally{stream.destroy();}
}
