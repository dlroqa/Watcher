// Return a bounded passage around the first matching keyword, preserving source text.
export function recallExcerpt(content,terms,limit=1200){
  const lower=content.toLocaleLowerCase();
  const positions=terms.map(term=>lower.indexOf(term)).filter(position=>position>=0);
  const loweredOffset=positions.length?Math.min(...positions):0;
  // Unicode lowercasing can expand a character (for example, İ becomes i + dot).
  // Convert the match offset back to the original string before clipping it.
  let first=0;
  if(loweredOffset){let left=1,right=content.length;while(left<right){const mid=Math.floor((left+right)/2);if(content.slice(0,mid).toLocaleLowerCase().length>loweredOffset)right=mid;else left=mid+1;}first=left-1;}
  let start=Math.max(0,Math.min(first-Math.floor(limit/3),content.length-limit));
  let end=Math.min(content.length,start+limit);
  // Never cut between the two UTF-16 code units of a supplementary character.
  const split=position=>position>0&&position<content.length&&content.charCodeAt(position-1)>=0xd800&&content.charCodeAt(position-1)<=0xdbff&&content.charCodeAt(position)>=0xdc00&&content.charCodeAt(position)<=0xdfff;
  if(split(start))start++;
  if(split(end))end--;
  if(end<start)end=start;
  return {text:content.slice(start,end),before:start>0,after:end<content.length};
}

// A query may match a title or terms across multiple messages. Show up to five
// matching messages, or the first message for a title-only match.
export function recallMessages(chat,terms){
  const messages=(chat.messages||[]).filter(message=>typeof message?.content==='string'&&message.content.length>0);
  const matched=messages.filter(message=>terms.some(term=>message.content.toLocaleLowerCase().includes(term)));
  return (matched.length?matched:messages.slice(0,1)).slice(0,5).map(message=>({message,excerpt:recallExcerpt(message.content,terms)}));
}
