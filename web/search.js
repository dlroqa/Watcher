// Search only the conversations already loaded for the signed-in account.
export function searchChats(chats,query){
  const terms=query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if(!terms.length)return chats;
  return chats.filter(chat=>{
    const fields=[chat.title||'',...(chat.messages||[]).map(message=>message.content||'')].map(value=>value.toLocaleLowerCase());
    return terms.every(term=>fields.some(value=>value.includes(term)));
  });
}
