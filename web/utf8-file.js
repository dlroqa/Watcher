// Callers check the file size before reading. Reject malformed UTF-8 instead of
// silently changing imported content with replacement characters.
export async function readUtf8File(file){
  const bytes=await file.arrayBuffer();
  try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
  catch{throw new Error('The file is not valid UTF-8.');}
}
