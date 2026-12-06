// Device-local encrypted memory storage. Account IDs organize records but do
// not authorize access to IndexedDB; the passphrase supplies the encryption key.
const DATABASE='watcher-memory-vault',ITERATIONS=600000,MAX_RECORD=65536;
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
  #db;#account;#key;
  constructor(db,account,key){this.#db=db;this.#account=account;this.#key=key;}
  #unlocked(){if(!this.#key)throw new Error('Vault is locked');return this.#key;}
  lock(){this.#key=null;this.#db.close();}
  async put(id,value){
    identifier(id);if(id==='$verifier')throw new Error('Invalid vault identifier');const key=this.#unlocked();
    let text;try{text=JSON.stringify(value);}catch{throw new Error('Memory must be JSON serializable');}
    if(typeof text!=='string'||encoder.encode(text).length>MAX_RECORD)throw new Error('Memory exceeds storage limit');
    const encrypted=await encrypt(key,this.#account,id,encoder.encode(text));this.#unlocked();
    await write(this.#db,'records','put',{account:this.#account,id,...encrypted});
  }
  async get(id){
    identifier(id);const key=this.#unlocked(),record=await get(this.#db,'records',[this.#account,id]);this.#unlocked();
    if(!record)return null;
    try{const text=decoder.decode(await decrypt(key,this.#account,id,record));this.#unlocked();return JSON.parse(text);}catch{throw new Error('Memory could not be decrypted');}
  }
  async delete(id){identifier(id);this.#unlocked();await write(this.#db,'records','delete',[this.#account,id]);}
  async listIds(){
    this.#unlocked();return new Promise((resolve,reject)=>{const ids=[],tx=this.#db.transaction('records'),range=IDBKeyRange.bound([this.#account,''],[this.#account,[]],false,true),request=tx.objectStore('records').openKeyCursor(range);request.onsuccess=()=>{const cursor=request.result;if(cursor){ids.push(cursor.primaryKey[1]);cursor.continue();}else resolve(ids);};request.onerror=()=>reject(request.error);});
  }
}
