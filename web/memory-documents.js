// The plaintext export is untrusted input. Copy only supported, bounded fields.
export function parseMemoryDocuments(text){
  if(typeof text!=='string'||text.length>10*1024*1024||new TextEncoder().encode(text).length>10*1024*1024)throw new Error('Invalid memory document file');
  let value;try{value=JSON.parse(text);}catch{throw new Error('Invalid memory document file');}
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['format','version','documents'].includes(key))||value.format!=='watcher-memory-documents'||value.version!==1||!Array.isArray(value.documents)||!value.documents.length||value.documents.length>1000)throw new Error('Invalid memory document file');
  const ids=new Set();return value.documents.map(document=>{
    if(!document||typeof document!=='object'||Array.isArray(document)||Object.keys(document).some(key=>!['id','text','sourceIncomplete'].includes(key))||typeof document.id!=='string'||!document.id||document.id.length>256||ids.has(document.id)||typeof document.text!=='string'||!document.text.trim()||document.text.length>16000||(document.sourceIncomplete!==undefined&&typeof document.sourceIncomplete!=='boolean'))throw new Error('Invalid memory document file');
    ids.add(document.id);return {text:document.text,...(document.sourceIncomplete===true?{sourceIncomplete:true}:{})};
  });
}
