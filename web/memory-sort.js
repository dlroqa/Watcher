// Sorting is a display aid; timestamps come from the device or imported data.
function timestamp(value){return Number.isSafeInteger(value)&&value>=0&&value<=8640000000000000?value:null;}
function byId(a,b){return a.id<b.id?-1:a.id>b.id?1:0;}
export function sortMemories(items,mode){
  if(mode==='stored')return items;
  const copy=[...items];
  if(mode==='text')return copy.sort((a,b)=>{const x=a.text.normalize('NFC').toLowerCase(),y=b.text.normalize('NFC').toLowerCase();return x<y?-1:x>y?1:byId(a,b);});
  if(!['saved-newest','saved-oldest','changed-newest'].includes(mode))throw new Error('Invalid memory sort');
  const time=item=>mode==='changed-newest'?(timestamp(item.value?.updatedAt)??timestamp(item.value?.createdAt)):timestamp(item.value?.createdAt);
  return copy.sort((a,b)=>{const x=time(a),y=time(b);if(x===null||y===null)return x===y?byId(a,b):x===null?1:-1;return (mode==='saved-oldest'?x-y:y-x)||byId(a,b);});
}
