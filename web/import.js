import {validModelRecord} from './model-record.js';

/**
 * @param {{format:string,version:number,conversations:Array<{title:string,updated:number,messages:Array<{role:string,content:string,status?:string,selectedModel?:{provider:string,modelId:string,revision:string|null}}>} >}} data
 * @param {string} userId
 * @param {()=>string} makeId
 */
export function validateImport(data,userId,makeId=()=>crypto.randomUUID()){
  if(!data||data.format!=='watcher-conversations'||data.version!==1||!Array.isArray(data.conversations)||data.conversations.length>1000) throw new Error('This is not a supported Watcher export.');
  return data.conversations.map(chat=>{
    if(!chat||typeof chat.title!=='string'||chat.title.length>200||!Number.isFinite(chat.updated)||!Array.isArray(chat.messages)||chat.messages.length>1000) throw new Error('The export contains an invalid conversation.');
    const messages=chat.messages.map(message=>{
      if(!message||!['user','assistant'].includes(message.role)||typeof message.content!=='string'||message.content.length>2*1024*1024) throw new Error('The export contains an invalid message.');
      if(message.status!==undefined&&(message.role!=='assistant'||message.status!=='incomplete')) throw new Error('The export contains an invalid message status.');
      if(message.selectedModel!==undefined&&(message.role!=='assistant'||!validModelRecord(message.selectedModel))) throw new Error('The export contains an invalid model selection.');
      return {role:message.role,content:message.content,...(message.status?{status:message.status}:{}),...(message.selectedModel?{selectedModel:{...message.selectedModel}}:{})};
    });
    return {id:makeId(),userId,title:chat.title,updated:chat.updated,messages};
  });
}
