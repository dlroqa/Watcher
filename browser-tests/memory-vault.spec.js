import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';

test('encrypted memory stays local, unlocks by passphrase, and detects record substitution',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));
  await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js');
    const vault=await createMemoryVault('alice','correct horse battery staple');
    await vault.put('one',{text:'secret memory phrase',embedding:[0.2,0.4]});
    const ids=await vault.listIds(),value=await vault.get('one');
    const db=await new Promise((resolve,reject)=>{const req=indexedDB.open('watcher-memory-vault');req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
    const stored=await new Promise((resolve,reject)=>{const req=db.transaction('records').objectStore('records').get(['alice','one']);req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
    const plaintext=new TextDecoder().decode(stored.ciphertext).includes('secret memory phrase');
    await new Promise((resolve,reject)=>{const tx=db.transaction('records','readwrite');tx.objectStore('records').put({...stored,id:'two'});tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});db.close();
    let tampered=false;try{await vault.get('two');}catch{tampered=true;}
    await vault.delete('one');const deleted=await vault.get('one');vault.lock();
    let locked=false;try{await vault.listIds();}catch{locked=true;}
    let wrong=false;try{await unlockMemoryVault('alice','incorrect password here');}catch{wrong=true;}
    const reopened=await unlockMemoryVault('alice','correct horse battery staple');const remaining=await reopened.listIds();reopened.lock();
    return {ids,value,plaintext,tampered,deleted,locked,wrong,remaining};
  });
  expect(result).toEqual({ids:['one'],value:{text:'secret memory phrase',embedding:[0.2,0.4]},plaintext:false,tampered:true,deleted:null,locked:true,wrong:true,remaining:['two']});
});

test('encrypted backup restores atomically and rejects wrong passwords or tampering',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));
  await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault,restoreMemoryVault}=await import('/memory-vault-test-module.js');
    const password='correct horse battery staple',vault=await createMemoryVault('alice',password);
    await vault.put('one',{text:'backup secret'});await vault.put('two',{text:'second'});
    const backup=await vault.exportBackup();vault.lock();
    let conflict=false;try{await restoreMemoryVault('alice',password,backup);}catch{conflict=true;}
    await new Promise((resolve,reject)=>{const req=indexedDB.deleteDatabase('watcher-memory-vault');req.onsuccess=resolve;req.onerror=()=>reject(req.error);});
    let wrong=false;try{await restoreMemoryVault('alice','incorrect password here',backup);}catch{wrong=true;}
    const altered=JSON.parse(backup),payload=JSON.parse(altered.payload);payload.records.pop();altered.payload=JSON.stringify(payload);
    let tampered=false;try{await restoreMemoryVault('alice',password,JSON.stringify(altered));}catch{tampered=true;}
    let wrongAccount=false;try{await restoreMemoryVault('bob',password,backup);}catch{wrongAccount=true;}
    await restoreMemoryVault('alice',password,backup);
    const restored=await unlockMemoryVault('alice',password),ids=await restored.listIds(),value=await restored.get('one');restored.lock();
    return {conflict,wrong,tampered,wrongAccount,ids,value,plaintext:backup.includes('backup secret')};
  });
  expect(result).toEqual({conflict:true,wrong:true,tampered:true,wrongAccount:true,ids:['one','two'],value:{text:'backup secret'},plaintext:false});
});
