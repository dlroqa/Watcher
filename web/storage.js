// A failed or blocked open can be retried on the next operation.
let cachedDatabase=null;
function database(){
  if(cachedDatabase)return cachedDatabase;
  let abandoned=false,promise;
  promise=new Promise((resolve,reject)=>{
    const request=indexedDB.open('watcher-local',2);
    request.onupgradeneeded=()=>{if(abandoned){request.transaction.abort();return;}const db=request.result,store=db.objectStoreNames.contains('conversations')?request.transaction.objectStore('conversations'):db.createObjectStore('conversations',{keyPath:'id'});if(!store.indexNames.contains('byUserId'))store.createIndex('byUserId','userId',{unique:false});};
    request.onsuccess=()=>{const db=request.result;if(abandoned){db.close();return;}db.onversionchange=()=>{db.close();if(cachedDatabase===promise)cachedDatabase=null;};resolve(db);};
    request.onerror=()=>reject(request.error);
    request.onblocked=()=>{abandoned=true;reject(new Error('Conversation database blocked; close other tabs and retry.'));};
  });
  cachedDatabase=promise;promise.catch(()=>{if(cachedDatabase===promise)cachedDatabase=null;});return promise;
}
export async function listChats(userId){if(typeof userId!=='string'||!userId)throw new Error('Invalid conversation account');const db=await database();return new Promise((resolve,reject)=>{const req=db.transaction('conversations').objectStore('conversations').index('byUserId').getAll(userId);req.onsuccess=()=>resolve(req.result.filter(c=>c.userId===userId).sort((a,b)=>b.updated-a.updated));req.onerror=()=>reject(req.error);});}
// Compare the caller's last saved snapshot in the same transaction as the write.
export async function saveChat(chat,expected){const db=await database();return new Promise((resolve,reject)=>{const tx=db.transaction('conversations','readwrite'),store=tx.objectStore('conversations');let conflict=false;const req=store.get(chat.id);req.onsuccess=()=>{if(JSON.stringify(req.result??null)!==JSON.stringify(expected??null)){conflict=true;tx.abort();return;}store.put(chat);};tx.oncomplete=()=>resolve();tx.onabort=()=>{const error=new Error(conflict?'Conversation changed in another tab':'Conversation save failed');if(conflict)error.code='CHAT_CONFLICT';reject(error);};tx.onerror=()=>{};});}
export async function importChats(chats){const db=await database();return new Promise((resolve,reject)=>{const tx=db.transaction('conversations','readwrite');const store=tx.objectStore('conversations');for(const chat of chats)store.add(chat);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error||new Error('Import failed'));tx.onerror=()=>{};});}
export async function deleteChat(userId,id,expected){const db=await database();return new Promise((resolve,reject)=>{const tx=db.transaction('conversations','readwrite'),store=tx.objectStore('conversations');let found=false,conflict=false;const request=store.get(id);request.onsuccess=()=>{if(request.result?.userId===userId){if(JSON.stringify(request.result)!==JSON.stringify(expected)){conflict=true;tx.abort();return;}found=true;store.delete(id);}};tx.oncomplete=()=>resolve(found);tx.onabort=()=>{const error=new Error(conflict?'Conversation changed in another tab':'Delete failed');if(conflict)error.code='CHAT_CONFLICT';reject(error);};tx.onerror=()=>{};});}
