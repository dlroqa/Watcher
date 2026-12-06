// Device-local encrypted memory storage. Account IDs organize records but do
// not authorize access to IndexedDB; the passphrase supplies the encryption key.
const DATABASE='watcher-memory-vault',ITERATIONS=600000,MAX_RECORD=65536;
const MAX_BACKUP=10*1024*1024,MAX_BACKUP_RECORDS=1000;
// Leave space for base64 and escaped identifiers in the backup envelope.
const MAX_VAULT_CIPHERTEXT=5*1024*1024;
const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
const aad=(account,id)=>encoder.encode(JSON.stringify(['watcher-memory-vault',1,account,id]));
function identifier(value){if(typeof value!=='string'||!value||value.length>256)throw new Error('Invalid vault identifier');}
function passphrase(value){if(typeof value!=='string'||value.length<12||value.length>1024)throw new Error('Passphrase must contain 12–1024 characters');}
async function database(){return new Promise((resolve,reject)=>{const request=indexedDB.open(DATABASE,1);request.onupgradeneeded=()=>{request.result.createObjectStore('vaults',{keyPath:'account'});request.result.createObjectStore('records',{keyPath:['account','id']});};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);request.onblocked=()=>reject(new Error('Vault database blocked'));});}
async function keyFor(password,salt){const material=await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveKey']);return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:ITERATIONS},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);}
async function encrypt(key,account,id,value){const iv=crypto.getRandomValues(new Uint8Array(12));const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(account,id)},key,value);return {iv,ciphertext};}
async function decrypt(key,account,id,record){return crypto.subtle.decrypt({name:'AES-GCM',iv:record.iv,additionalData:aad(account,id)},key,record.ciphertext);}
function get(db,store,key){return new Promise((resolve,reject)=>{const tx=db.transaction(store),request=tx.objectStore(store).get(key);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});}
function write(db,store,method,value){return new Promise((resolve,reject)=>{const tx=db.transaction(store,'readwrite');tx.objectStore(store)[method](value);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error||new Error('Vault write failed'));});}
function writeMemory(db,account,id,encrypted){return new Promise((resolve,reject)=>{
  let count=0,total=encrypted.ciphertext.byteLength,limitExceeded=false;
  const tx=db.transaction('records','readwrite'),store=tx.objectStore('records'),range=IDBKeyRange.bound([account,''],[account,[]],false,true),cursor=store.openCursor(range);
  cursor.onsuccess=()=>{const c=cursor.result;if(c){if(c.value.id!==id){count++;total+=c.value.ciphertext?.byteLength||0;}c.continue();return;}if(count>=MAX_BACKUP_RECORDS||total>MAX_VAULT_CIPHERTEXT){limitExceeded=true;tx.abort();return;}store.put({account,id,...encrypted});};
  tx.oncomplete=resolve;tx.onabort=()=>reject(limitExceeded?new Error('Vault is full; delete memories before saving more.'):tx.error||new Error('Vault write failed'));
});}
function base64(bytes){const array=new Uint8Array(bytes);let binary='';for(let i=0;i<array.length;i++)binary+=String.fromCharCode(array[i]);return btoa(binary);}
function bytes(text,max){if(typeof text!=='string'||text.length>Math.ceil(max/3)*4||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text))throw new Error('Invalid vault backup');const binary=atob(text);if(binary.length>max)throw new Error('Invalid vault backup');return Uint8Array.from(binary,c=>c.charCodeAt(0));}
function packed(record){return {iv:base64(record.iv),ciphertext:base64(record.ciphertext)};}
function unpack(record,max){if(!record||typeof record!=='object')throw new Error('Invalid vault backup');const iv=bytes(record.iv,12),ciphertext=bytes(record.ciphertext,max);if(iv.length!==12||ciphertext.length<16)throw new Error('Invalid vault backup');return {iv,ciphertext};}
function snapshot(db,account){return new Promise((resolve,reject)=>{let total=0;const records=[],tx=db.transaction(['vaults','records']),vault=tx.objectStore('vaults').get(account),range=IDBKeyRange.bound([account,''],[account,[]],false,true),cursor=tx.objectStore('records').openCursor(range);cursor.onsuccess=()=>{const c=cursor.result;if(c){records.push(c.value);total+=c.value.ciphertext?.byteLength||0;if(records.length>MAX_BACKUP_RECORDS||total>MAX_BACKUP){tx.abort();return;}c.continue();}};tx.oncomplete=()=>resolve({vault:vault.result,records});tx.onabort=()=>reject(tx.error||new Error('Vault backup limit exceeded'));});}

// Restores only into an empty account slot; all records and metadata are added atomically.
export async function restoreMemoryVault(account,password,backup){
  identifier(account);passphrase(password);
  if(typeof backup!=='string'||backup.length>MAX_BACKUP)throw new Error('Invalid vault backup');
  let outer,payload;try{outer=JSON.parse(backup);if(outer.format!=='watcher-memory-backup-v1'||typeof outer.payload!=='string')throw 0;payload=JSON.parse(outer.payload);}catch{throw new Error('Invalid vault backup');}
  if(!payload||payload.account!==account||payload.version!==1||payload.iterations!==ITERATIONS||!Array.isArray(payload.records)||payload.records.length>MAX_BACKUP_RECORDS)throw new Error('Invalid vault backup');
  const salt=bytes(payload.salt,16);if(salt.length!==16)throw new Error('Invalid vault backup');
  const verifier=unpack(payload.verifier,256),seal=unpack(outer.seal,128),key=await keyFor(password,salt);
  try{
    const digest=await crypto.subtle.digest('SHA-256',encoder.encode(outer.payload));
    const restored=await decrypt(key,account,'$backup',seal);
    const a=new Uint8Array(digest),b=new Uint8Array(restored);if(a.length!==b.length||a.some((v,i)=>v!==b[i]))throw 0;
    if(decoder.decode(await decrypt(key,account,'$verifier',verifier))!=='watcher-memory-vault-v1')throw 0;
  }catch{throw new Error('Unable to verify vault backup');}
  const records=[],seen=new Set();
  try{for(const item of payload.records){identifier(item.id);if(item.id==='$verifier'||seen.has(item.id))throw 0;seen.add(item.id);const encrypted=unpack(item,MAX_RECORD+16);JSON.parse(decoder.decode(await decrypt(key,account,item.id,encrypted)));records.push({account,id:item.id,...encrypted});}}catch{throw new Error('Unable to verify vault backup');}
  const db=await database();
  try{await new Promise((resolve,reject)=>{const tx=db.transaction(['vaults','records'],'readwrite'),vaults=tx.objectStore('vaults'),store=tx.objectStore('records'),range=IDBKeyRange.bound([account,''],[account,[]],false,true),existing=store.openKeyCursor(range);existing.onsuccess=()=>{if(existing.result){tx.abort();return;}vaults.add({account,version:1,iterations:ITERATIONS,salt,...verifier});for(const record of records)store.add(record);};tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error('Vault restore failed'));});}
  finally{db.close();}
}

export async function createMemoryVault(account,password){
  identifier(account);passphrase(password);
  const db=await database();
  try{
    const salt=crypto.getRandomValues(new Uint8Array(16)),key=await keyFor(password,salt);
    const verifier=await encrypt(key,account,'$verifier',encoder.encode('watcher-memory-vault-v1'));
    await write(db,'vaults','add',{account,version:1,salt,iterations:ITERATIONS,...verifier});
    return new MemoryVault(db,account,key);
  }catch(error){db.close();throw error;}
}
export async function unlockMemoryVault(account,password){
  identifier(account);passphrase(password);const db=await database();
  try{
    const record=await get(db,'vaults',account);
    if(!record||record.version!==1||record.iterations!==ITERATIONS||!(record.salt instanceof Uint8Array)||record.salt.length!==16)throw new Error('Vault unavailable');
    const key=await keyFor(password,record.salt);
    let value;try{value=decoder.decode(await decrypt(key,account,'$verifier',record));}catch{throw new Error('Unable to unlock vault');}
    if(value!=='watcher-memory-vault-v1')throw new Error('Unable to unlock vault');
    return new MemoryVault(db,account,key);
  }catch(error){db.close();throw error;}
}
class MemoryVault{
  #db;#account;#key;#channel;
  constructor(db,account,key){this.#db=db;this.#account=account;this.#key=key;this.#channel=typeof BroadcastChannel==='function'?new BroadcastChannel('watcher-memory-vault-changes'):null;}
  #unlocked(){if(!this.#key)throw new Error('Vault is locked');return this.#key;}
  onChange(listener){this.#unlocked();if(typeof listener!=='function')throw new Error('Invalid change listener');const handler=event=>{if(event.data?.type==='changed'&&event.data.account===this.#account)listener();};this.#channel?.addEventListener('message',handler);return ()=>this.#channel?.removeEventListener('message',handler);}
  #notify(){this.#channel?.postMessage({type:'changed',account:this.#account});}
  lock(){this.#key=null;this.#channel?.close();this.#channel=null;this.#db.close();}
  async put(id,value){
    identifier(id);if(id==='$verifier')throw new Error('Invalid vault identifier');const key=this.#unlocked();
    let text;try{text=JSON.stringify(value);}catch{throw new Error('Memory must be JSON serializable');}
    if(typeof text!=='string'||encoder.encode(text).length>MAX_RECORD)throw new Error('Memory exceeds storage limit');
    const encrypted=await encrypt(key,this.#account,id,encoder.encode(text));this.#unlocked();
    await writeMemory(this.#db,this.#account,id,encrypted);this.#notify();
  }
  async get(id){
    identifier(id);const key=this.#unlocked(),record=await get(this.#db,'records',[this.#account,id]);this.#unlocked();
    if(!record)return null;
    try{const text=decoder.decode(await decrypt(key,this.#account,id,record));this.#unlocked();return JSON.parse(text);}catch{throw new Error('Memory could not be decrypted');}
  }
  async delete(id){identifier(id);this.#unlocked();await write(this.#db,'records','delete',[this.#account,id]);this.#notify();}
  async listIds(){
    this.#unlocked();return new Promise((resolve,reject)=>{const ids=[],tx=this.#db.transaction('records'),range=IDBKeyRange.bound([this.#account,''],[this.#account,[]],false,true),request=tx.objectStore('records').openKeyCursor(range);request.onsuccess=()=>{const cursor=request.result;if(cursor){ids.push(cursor.primaryKey[1]);cursor.continue();}else resolve(ids);};request.onerror=()=>reject(request.error);});
  }
  async exportBackup(){
    const key=this.#unlocked(),{vault,records}=await snapshot(this.#db,this.#account);this.#unlocked();
    if(!vault)throw new Error('Vault unavailable');
    const payload=JSON.stringify({account:this.#account,version:vault.version,iterations:vault.iterations,salt:base64(vault.salt),verifier:packed(vault),records:records.map(record=>({id:record.id,...packed(record)}))});
    if(payload.length>MAX_BACKUP-1024)throw new Error('Vault backup limit exceeded');
    const digest=await crypto.subtle.digest('SHA-256',encoder.encode(payload)),seal=await encrypt(key,this.#account,'$backup',digest);this.#unlocked();
    const backup=JSON.stringify({format:'watcher-memory-backup-v1',payload,seal:packed(seal)});if(encoder.encode(backup).length>MAX_BACKUP)throw new Error('Vault backup limit exceeded');return backup;
  }
}
