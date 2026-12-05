const database=new Promise((resolve,reject)=>{
  const request=indexedDB.open('watcher-local',1);
  request.onupgradeneeded=()=>request.result.createObjectStore('conversations',{keyPath:'id'});
  request.onsuccess=()=>resolve(request.result); request.onerror=()=>reject(request.error);
});
export async function listChats(userId){const db=await database;return new Promise((resolve,reject)=>{const req=db.transaction('conversations').objectStore('conversations').getAll();req.onsuccess=()=>resolve(req.result.filter(c=>c.userId===userId).sort((a,b)=>b.updated-a.updated));req.onerror=()=>reject(req.error);});}
export async function saveChat(chat){const db=await database;return new Promise((resolve,reject)=>{const tx=db.transaction('conversations','readwrite');tx.objectStore('conversations').put(chat);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);});}
export async function importChats(chats){const db=await database;return new Promise((resolve,reject)=>{const tx=db.transaction('conversations','readwrite');const store=tx.objectStore('conversations');for(const chat of chats)store.add(chat);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error||new Error('Import failed'));tx.onerror=()=>{};});}
export async function deleteChat(userId,id){const db=await database;return new Promise((resolve,reject)=>{const tx=db.transaction('conversations','readwrite'),store=tx.objectStore('conversations');let found=false;const request=store.get(id);request.onsuccess=()=>{if(request.result?.userId===userId){found=true;store.delete(id);}};tx.oncomplete=()=>resolve(found);tx.onabort=()=>reject(tx.error||new Error('Delete failed'));tx.onerror=()=>{};});}
