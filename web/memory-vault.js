// Device-local encrypted memory storage. Account IDs organize records but do
// not authorize access to IndexedDB; the passphrase supplies the encryption key.
const DATABASE='watcher-memory-vault',ITERATIONS=600000,MAX_RECORD=65536;
const MAX_BACKUP=10*1024*1024,MAX_BACKUP_RECORDS=1000;
// Leave space for base64 and escaped identifiers in the backup envelope.
const MAX_VAULT_CIPHERTEXT=5*1024*1024;
const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
function openChannel(){try{return typeof BroadcastChannel==='function'?new BroadcastChannel('watcher-memory-vault-changes'):null;}catch{return null;}}
function closeChannel(channel){try{channel?.close();}catch{}}
function announce(account){const channel=openChannel();try{channel?.postMessage({type:'changed',account});}catch{}finally{closeChannel(channel);}}
const aad=(account,id)=>encoder.encode(JSON.stringify(['watcher-memory-vault',1,account,id]));
function identifier(value){if(typeof value!=='string'||!value||value.length>256)throw new Error('Invalid vault identifier');}
function passphrase(value){if(typeof value!=='string'||value.length<12||value.length>1024)throw new Error('Passphrase must contain 12–1024 characters');}
function newPassphrase(value){passphrase(value);if(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value))throw new Error('New passphrase must contain valid Unicode');}
async function database(){return new Promise((resolve,reject)=>{let abandoned=false;const request=indexedDB.open(DATABASE,1);request.onupgradeneeded=()=>{if(abandoned){request.transaction.abort();return;}request.result.createObjectStore('vaults',{keyPath:'account'});request.result.createObjectStore('records',{keyPath:['account','id']});};request.onsuccess=()=>{const db=request.result;if(abandoned){db.close();return;}db.onversionchange=()=>db.close();resolve(db);};request.onerror=()=>reject(request.error);request.onblocked=()=>{abandoned=true;reject(new Error('Vault database blocked'));};});}
async function keyFor(password,salt){const material=await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveKey']);return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:ITERATIONS},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);}
async function encrypt(key,account,id,value){const iv=crypto.getRandomValues(new Uint8Array(12));const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(account,id)},key,value);return {iv,ciphertext};}
async function decrypt(key,account,id,record){return crypto.subtle.decrypt({name:'AES-GCM',iv:record.iv,additionalData:aad(account,id)},key,record.ciphertext);}
function get(db,store,key){return new Promise((resolve,reject)=>{const tx=db.transaction(store),request=tx.objectStore(store).get(key);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});}
function write(db,store,method,value){return new Promise((resolve,reject)=>{const tx=db.transaction(store,'readwrite');tx.objectStore(store)[method](value);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error||new Error('Vault write failed'));});}
function writeMemory(db,account,id,encrypted,stamp,expected=null){return new Promise((resolve,reject)=>{
  let count=0,total=encrypted.ciphertext.byteLength,found=false,reason='Vault write failed';
  const tx=db.transaction(['vaults','records'],'readwrite'),store=tx.objectStore('records'),vault=tx.objectStore('vaults').get(account),range=IDBKeyRange.bound([account,''],[account,[]],false,true);
  vault.onsuccess=()=>{if(safeStamp(vault.result)!==stamp){reason='Vault key changed; unlock again.';tx.abort();return;}const cursor=store.openCursor(range);cursor.onsuccess=()=>{const c=cursor.result;if(c){if(c.value.id!==id){count++;total+=c.value.ciphertext?.byteLength||0;}else if(expected!==null){found=true;let current;try{current=JSON.stringify(packed(c.value));}catch{}if(current!==expected){reason='Memory changed or was deleted. Lock and unlock the vault to refresh.';tx.abort();return;}}c.continue();return;}if(expected!==null&&!found){reason='Memory changed or was deleted. Lock and unlock the vault to refresh.';tx.abort();return;}if(count>=MAX_BACKUP_RECORDS||total>MAX_VAULT_CIPHERTEXT){reason='Vault is full; delete memories before saving more.';tx.abort();return;}store.put({account,id,...encrypted});};};
  tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error(reason));
});}
// Add a prepared batch only if the key and capacity remain valid. Existing
// records are never overwritten, including when a generated ID collides.
function writeNewMemories(db,account,records,stamp){return new Promise((resolve,reject)=>{
  let count=0,total=records.reduce((sum,record)=>sum+record.ciphertext.byteLength,0),reason='Memory save failed';
  const ids=new Set(records.map(record=>record.id)),tx=db.transaction(['vaults','records'],'readwrite'),store=tx.objectStore('records'),vault=tx.objectStore('vaults').get(account),range=IDBKeyRange.bound([account,''],[account,[]],false,true);
  vault.onsuccess=()=>{if(safeStamp(vault.result)!==stamp){reason='Vault key changed; unlock again.';tx.abort();return;}const cursor=store.openCursor(range);cursor.onsuccess=()=>{const c=cursor.result;if(c){if(ids.has(c.value.id)){reason='Memory ID already exists; no memories were saved.';tx.abort();return;}count++;total+=c.value.ciphertext?.byteLength||0;c.continue();return;}if(count+records.length>MAX_BACKUP_RECORDS||total>MAX_VAULT_CIPHERTEXT){reason='Vault is full; no memories were saved.';tx.abort();return;}for(const record of records)store.add({account,...record});};};
  tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error(reason));
});}
function base64(bytes){const array=new Uint8Array(bytes);let binary='';for(let i=0;i<array.length;i++)binary+=String.fromCharCode(array[i]);return btoa(binary);}
function bytes(text,max){if(typeof text!=='string'||text.length>Math.ceil(max/3)*4||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text))throw new Error('Invalid vault backup');const binary=atob(text);if(binary.length>max)throw new Error('Invalid vault backup');return Uint8Array.from(binary,c=>c.charCodeAt(0));}
function packed(record){return {iv:base64(record.iv),ciphertext:base64(record.ciphertext)};}
function safeStamp(record){try{return JSON.stringify([record.version,record.iterations,base64(record.salt),packed(record)]);}catch{return null;}}
function unpack(record,max){if(!record||typeof record!=='object')throw new Error('Invalid vault backup');const iv=bytes(record.iv,12),ciphertext=bytes(record.ciphertext,max);if(iv.length!==12||ciphertext.length<16)throw new Error('Invalid vault backup');return {iv,ciphertext};}
function snapshot(db,account){return new Promise((resolve,reject)=>{let total=0;const records=[],tx=db.transaction(['vaults','records']),vault=tx.objectStore('vaults').get(account),range=IDBKeyRange.bound([account,''],[account,[]],false,true),cursor=tx.objectStore('records').openCursor(range);cursor.onsuccess=()=>{const c=cursor.result;if(c){records.push(c.value);total+=c.value.ciphertext?.byteLength||0;if(records.length>MAX_BACKUP_RECORDS||total>MAX_BACKUP){tx.abort();return;}c.continue();}};tx.oncomplete=()=>resolve({vault:vault.result,records});tx.onabort=()=>reject(tx.error||new Error('Vault backup limit exceeded'));});}
function deleteMemory(db,account,id,stamp,expected=null){return new Promise((resolve,reject)=>{
  let reason='Vault delete failed';const tx=db.transaction(['vaults','records'],'readwrite'),request=tx.objectStore('vaults').get(account),store=tx.objectStore('records');
  request.onsuccess=()=>{if(safeStamp(request.result)!==stamp){reason='Vault key changed; unlock again.';tx.abort();return;}if(expected===null){store.delete([account,id]);return;}const current=store.get([account,id]);current.onsuccess=()=>{let actual;try{if(current.result)actual=JSON.stringify(packed(current.result));}catch{}if(actual!==expected){reason='Memory changed or was deleted. Lock and unlock the vault to refresh.';tx.abort();return;}store.delete([account,id]);};};
  tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error(reason));
});}
// Delete only the exact ciphertext snapshots that were reviewed. All checks and
// deletions share one transaction, so a changed record prevents every deletion.
function deleteReviewedMemories(db,account,stamp,expected){return new Promise((resolve,reject)=>{
  let reason='Memory deletion failed',remaining=expected.length;const tx=db.transaction(['vaults','records'],'readwrite'),store=tx.objectStore('records'),vault=tx.objectStore('vaults').get(account);
  vault.onsuccess=()=>{
    if(safeStamp(vault.result)!==stamp){reason='Vault key changed; unlock again.';tx.abort();return;}
    for(const item of expected){const request=store.get([account,item.id]);request.onsuccess=()=>{let current;try{if(request.result)current=JSON.stringify(packed(request.result));}catch{}if(current!==item.encrypted){reason='Memory changed or was deleted. Lock and unlock the vault to refresh.';tx.abort();return;}if(--remaining===0)for(const selected of expected)store.delete([account,selected.id]);};}
  };
  tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error(reason));
});}
function commitRotation(db,account,stamp,records,metadata,replacements){return new Promise((resolve,reject)=>{
  let changed=false,count=0;const expected=new Map(records.map(record=>[record.id,JSON.stringify(packed(record))]));
  const tx=db.transaction(['vaults','records'],'readwrite'),store=tx.objectStore('records'),vault=tx.objectStore('vaults').get(account),range=IDBKeyRange.bound([account,''],[account,[]],false,true);
  vault.onsuccess=()=>{if(safeStamp(vault.result)!==stamp){changed=true;tx.abort();return;}const cursor=store.openCursor(range);cursor.onsuccess=()=>{const c=cursor.result;if(c){let current;try{current=JSON.stringify(packed(c.value));}catch{}if(!expected.has(c.value.id)||expected.get(c.value.id)!==current){changed=true;tx.abort();return;}count++;c.continue();return;}if(count!==records.length){changed=true;tx.abort();return;}tx.objectStore('vaults').put(metadata);for(const record of replacements)store.put(record);};};
  tx.oncomplete=resolve;tx.onabort=()=>reject(changed?new Error('Vault changed during passphrase rotation; try again.'):tx.error||new Error('Passphrase rotation failed'));
});}

// Removes this account's local vault atomically; it does not touch backups.
export async function resetMemoryVault(account){
  identifier(account);const db=await database();
  try{await new Promise((resolve,reject)=>{const tx=db.transaction(['vaults','records'],'readwrite'),range=IDBKeyRange.bound([account,''],[account,[]],false,true);tx.objectStore('vaults').delete(account);tx.objectStore('records').delete(range);tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error('Vault reset failed'));});}
  finally{db.close();}
  announce(account);
}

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
  // A fresh key prevents previously unlocked instances from writing after a
  // reset and restoration of the same older backup.
  const restoredSalt=crypto.getRandomValues(new Uint8Array(16)),restoredKey=await keyFor(password,restoredSalt),records=[],seen=new Set();
  try{for(const item of payload.records){identifier(item.id);if(item.id==='$verifier'||seen.has(item.id))throw 0;seen.add(item.id);const encrypted=unpack(item,MAX_RECORD+16),plaintext=await decrypt(key,account,item.id,encrypted);JSON.parse(decoder.decode(plaintext));records.push({account,id:item.id,...await encrypt(restoredKey,account,item.id,plaintext)});}}catch{throw new Error('Unable to verify vault backup');}
  const restoredVerifier=await encrypt(restoredKey,account,'$verifier',encoder.encode('watcher-memory-vault-v1'));
  const db=await database();
  try{await new Promise((resolve,reject)=>{const tx=db.transaction(['vaults','records'],'readwrite'),vaults=tx.objectStore('vaults'),store=tx.objectStore('records'),range=IDBKeyRange.bound([account,''],[account,[]],false,true),existing=store.openKeyCursor(range);existing.onsuccess=()=>{if(existing.result){tx.abort();return;}vaults.add({account,version:1,iterations:ITERATIONS,salt:restoredSalt,...restoredVerifier});for(const record of records)store.add(record);};tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error('Vault restore failed'));});}
  finally{db.close();}
  announce(account);
}

export async function createMemoryVault(account,password){
  identifier(account);newPassphrase(password);
  const db=await database();
  try{
    const salt=crypto.getRandomValues(new Uint8Array(16)),key=await keyFor(password,salt);
    const verifier=await encrypt(key,account,'$verifier',encoder.encode('watcher-memory-vault-v1'));
    await write(db,'vaults','add',{account,version:1,salt,iterations:ITERATIONS,...verifier});
    announce(account);
    return new MemoryVault(db,account,key,{account,version:1,salt,iterations:ITERATIONS,...verifier});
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
    // Key derivation can overlap a rotation or reset in another instance.
    if(safeStamp(await get(db,'vaults',account))!==safeStamp(record))throw new Error('Vault key changed; unlock again.');
    return new MemoryVault(db,account,key,record);
  }catch(error){db.close();throw error;}
}
class MemoryVault{
  #db;#account;#key;#channel;#stamp;
  constructor(db,account,key,metadata){this.#db=db;this.#account=account;this.#key=key;this.#stamp=safeStamp(metadata);this.#channel=openChannel();db.addEventListener('versionchange',()=>this.lock());}
  #unlocked(){if(!this.#key)throw new Error('Vault is locked');return this.#key;}
  #assertKey(key,stamp){if(this.#unlocked()!==key||this.#stamp!==stamp)throw new Error('Vault key changed; unlock again.');}
  onChange(listener){this.#unlocked();if(typeof listener!=='function')throw new Error('Invalid change listener');const handler=event=>{if(event.data?.type==='changed'&&event.data.account===this.#account)listener();},versionHandler=()=>listener();try{this.#channel?.addEventListener('message',handler);}catch{}this.#db.addEventListener('versionchange',versionHandler);return ()=>{try{this.#channel?.removeEventListener('message',handler);}catch{}this.#db.removeEventListener('versionchange',versionHandler);};}
  #notify(){if(!this.#channel){announce(this.#account);return;}try{this.#channel.postMessage({type:'changed',account:this.#account});}catch{}}
  lock(){this.#key=null;closeChannel(this.#channel);this.#channel=null;this.#db.close();}
  async put(id,value){
    identifier(id);if(id==='$verifier')throw new Error('Invalid vault identifier');const key=this.#unlocked(),stamp=this.#stamp;
    let text;try{text=JSON.stringify(value);}catch{throw new Error('Memory must be JSON serializable');}
    if(typeof text!=='string'||encoder.encode(text).length>MAX_RECORD)throw new Error('Memory exceeds storage limit');
    const encrypted=await encrypt(key,this.#account,id,encoder.encode(text));this.#assertKey(key,stamp);
    await writeMemory(this.#db,this.#account,id,encrypted,stamp);this.#notify();
  }
  async putNewMany(entries){
    const key=this.#unlocked(),stamp=this.#stamp;
    if(!Array.isArray(entries)||!entries.length||entries.length>MAX_BACKUP_RECORDS)throw new Error('Invalid memory import');
    const seen=new Set(),records=[];let total=0;
    for(const entry of entries){
      if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new Error('Invalid memory import');
      const {id,value}=entry;identifier(id);if(id==='$verifier'||seen.has(id))throw new Error('Invalid memory import');seen.add(id);
      let text;try{text=JSON.stringify(value);}catch{throw new Error('Memory must be JSON serializable');}
      if(typeof text!=='string'||encoder.encode(text).length>MAX_RECORD)throw new Error('Memory exceeds storage limit');
      const encrypted=await encrypt(key,this.#account,id,encoder.encode(text));
      if(this.#unlocked()!==key||this.#stamp!==stamp)throw new Error('Vault key changed; unlock again.');
      total+=encrypted.ciphertext.byteLength;if(total>MAX_VAULT_CIPHERTEXT)throw new Error('Vault is full; no memories were saved.');records.push({id,...encrypted});
    }
    if(this.#unlocked()!==key||this.#stamp!==stamp)throw new Error('Vault key changed; unlock again.');
    await writeNewMemories(this.#db,this.#account,records,stamp);this.#notify();
  }
  async replace(id,expected,value){
    identifier(id);if(id==='$verifier')throw new Error('Invalid vault identifier');const key=this.#unlocked(),stamp=this.#stamp;
    let expectedText,text;try{expectedText=JSON.stringify(expected);text=JSON.stringify(value);}catch{throw new Error('Memory must be JSON serializable');}
    if(typeof expectedText!=='string'||typeof text!=='string'||encoder.encode(text).length>MAX_RECORD)throw new Error('Memory exceeds storage limit');
    const record=await get(this.#db,'records',[this.#account,id]);this.#assertKey(key,stamp);
    if(!record)throw new Error('Memory changed or was deleted. Lock and unlock the vault to refresh.');
    let original;try{original=JSON.stringify(JSON.parse(decoder.decode(await decrypt(key,this.#account,id,record))));}catch{throw new Error('Memory could not be decrypted');}
    this.#assertKey(key,stamp);if(original!==expectedText)throw new Error('Memory changed or was deleted. Lock and unlock the vault to refresh.');
    const encrypted=await encrypt(key,this.#account,id,encoder.encode(text));this.#assertKey(key,stamp);
    await writeMemory(this.#db,this.#account,id,encrypted,stamp,JSON.stringify(packed(record)));this.#notify();
  }
  async get(id){
    identifier(id);const key=this.#unlocked(),stamp=this.#stamp,record=await get(this.#db,'records',[this.#account,id]);this.#assertKey(key,stamp);
    if(!record)return null;
    let value;try{value=JSON.parse(decoder.decode(await decrypt(key,this.#account,id,record)));}catch{throw new Error('Memory could not be decrypted');}
    this.#assertKey(key,stamp);return value;
  }
  async deleteIfUnchanged(id,expected){
    identifier(id);if(id==='$verifier')throw new Error('Invalid vault identifier');const key=this.#unlocked(),stamp=this.#stamp;
    let expectedText;try{expectedText=JSON.stringify(expected);}catch{throw new Error('Memory must be JSON serializable');}
    if(typeof expectedText!=='string')throw new Error('Memory must be JSON serializable');
    const record=await get(this.#db,'records',[this.#account,id]);this.#assertKey(key,stamp);
    if(!record)throw new Error('Memory changed or was deleted. Lock and unlock the vault to refresh.');
    let original;try{original=JSON.stringify(JSON.parse(decoder.decode(await decrypt(key,this.#account,id,record))));}catch{throw new Error('Memory could not be decrypted');}
    this.#assertKey(key,stamp);if(original!==expectedText)throw new Error('Memory changed or was deleted. Lock and unlock the vault to refresh.');
    await deleteMemory(this.#db,this.#account,id,stamp,JSON.stringify(packed(record)));this.#notify();
  }
  async deleteManyIfUnchanged(entries){
    const key=this.#unlocked(),stamp=this.#stamp;
    if(!Array.isArray(entries)||!entries.length||entries.length>MAX_BACKUP_RECORDS)throw new Error('Invalid memory selection');
    const seen=new Set(),expected=[];
    for(const entry of entries){
      if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new Error('Invalid memory selection');
      const {id,value}=entry;identifier(id);if(id==='$verifier'||seen.has(id))throw new Error('Invalid memory selection');seen.add(id);
      let text;try{text=JSON.stringify(value);}catch{throw new Error('Memory must be JSON serializable');}if(typeof text!=='string')throw new Error('Memory must be JSON serializable');
      const record=await get(this.#db,'records',[this.#account,id]);this.#assertKey(key,stamp);
      if(!record)throw new Error('Memory changed or was deleted. Lock and unlock the vault to refresh.');
      let original;try{original=JSON.stringify(JSON.parse(decoder.decode(await decrypt(key,this.#account,id,record))));}catch{throw new Error('Memory could not be decrypted');}
      this.#assertKey(key,stamp);if(original!==text)throw new Error('Memory changed or was deleted. Lock and unlock the vault to refresh.');
      expected.push({id,encrypted:JSON.stringify(packed(record))});
    }
    this.#assertKey(key,stamp);await deleteReviewedMemories(this.#db,this.#account,stamp,expected);this.#notify();
  }
  async delete(id){identifier(id);this.#unlocked();await deleteMemory(this.#db,this.#account,id,this.#stamp);this.#notify();}
  async changePassphrase(password){
    newPassphrase(password);const oldKey=this.#unlocked(),stamp=this.#stamp,{vault,records}=await snapshot(this.#db,this.#account);this.#assertKey(oldKey,stamp);
    if(safeStamp(vault)!==stamp)throw new Error('Vault key changed; unlock again.');
    const salt=crypto.getRandomValues(new Uint8Array(16)),key=await keyFor(password,salt),replacements=[];
    for(const record of records){let plaintext;try{plaintext=await decrypt(oldKey,this.#account,record.id,record);}catch{throw new Error('Memory could not be decrypted; passphrase unchanged.');}const encrypted=await encrypt(key,this.#account,record.id,plaintext);replacements.push({account:this.#account,id:record.id,...encrypted});}
    const verifier=await encrypt(key,this.#account,'$verifier',encoder.encode('watcher-memory-vault-v1')),metadata={account:this.#account,version:1,salt,iterations:ITERATIONS,...verifier};
    this.#assertKey(oldKey,stamp);await commitRotation(this.#db,this.#account,stamp,records,metadata,replacements);
    if(!this.#key){
      // The transaction can commit after lock closes the database and channel.
      // Announce the change, but never restore a key to the locked instance.
      announce(this.#account);
      throw new Error('Vault was locked after the passphrase changed; unlock with the new passphrase.');
    }
    this.#key=key;this.#stamp=safeStamp(metadata);this.#notify();
  }
  async listIds(){
    this.#unlocked();return new Promise((resolve,reject)=>{const ids=[],tx=this.#db.transaction('records'),range=IDBKeyRange.bound([this.#account,''],[this.#account,[]],false,true),request=tx.objectStore('records').openKeyCursor(range);request.onsuccess=()=>{if(!this.#key){reject(new Error('Vault is locked'));return;}const cursor=request.result;if(cursor){ids.push(cursor.primaryKey[1]);cursor.continue();}else resolve(ids);};request.onerror=()=>reject(request.error);});
  }
  async exportBackup(){
    const key=this.#unlocked(),stamp=this.#stamp,{vault,records}=await snapshot(this.#db,this.#account);this.#assertKey(key,stamp);
    if(safeStamp(vault)!==stamp)throw new Error('Vault key changed; unlock again.');
    const payload=JSON.stringify({account:this.#account,version:vault.version,iterations:vault.iterations,salt:base64(vault.salt),verifier:packed(vault),records:records.map(record=>({id:record.id,...packed(record)}))});
    if(payload.length>MAX_BACKUP-1024)throw new Error('Vault backup limit exceeded');
    const digest=await crypto.subtle.digest('SHA-256',encoder.encode(payload)),seal=await encrypt(key,this.#account,'$backup',digest);this.#assertKey(key,stamp);
    const backup=JSON.stringify({format:'watcher-memory-backup-v1',payload,seal:packed(seal)});if(encoder.encode(backup).length>MAX_BACKUP)throw new Error('Vault backup limit exceeded');return backup;
  }
}
