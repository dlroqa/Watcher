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

test('vault changes notify other instances of the same account',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));
  await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js'),password='correct horse battery staple';
    const first=await createMemoryVault('alice',password),second=await unlockMemoryVault('alice',password),other=await createMemoryVault('bob',password);let calls=0;
    let received;const changed=new Promise(resolve=>{received=resolve;});first.onChange(()=>{calls++;received();});
    await other.put('other',{text:'other account'});await new Promise(resolve=>setTimeout(resolve,100));const afterOther=calls;
    await second.put('one',{text:'synthetic'});await changed;const afterSame=calls;
    first.lock();second.lock();other.lock();return {afterOther,afterSame};
  });
  expect(result).toEqual({afterOther:0,afterSame:1});
});

test('editing rejects stale records and concurrent changes without overwriting them',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const results=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js'),password='correct horse battery staple',results=[];
    for(const mode of ['edit','delete']){
      const first=await createMemoryVault(mode,password);await first.put('note',{text:'original',metadata:'retained'});const second=await unlockMemoryVault(mode,password);
      const expected=await first.get('note');let release,started;const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;}),subtle=crypto.subtle,original=subtle.encrypt;
      Object.defineProperty(subtle,'encrypt',{configurable:true,value:function(...args){delete subtle.encrypt;started();return gate.then(()=>original.apply(this,args));}});
      let rejected=false;
      try{
        const pending=first.replace('note',expected,{...expected,text:'my edit'}).then(()=>false,()=>true);await entered;
        if(mode==='edit')await second.put('note',{text:'other edit',metadata:'retained'});else await second.delete('note');
        release();rejected=await pending;
      }finally{release();delete subtle.encrypt;}
      const current=await second.get('note');let staleRejected=false;try{await first.replace('note',expected,{text:'stale edit'});}catch{staleRejected=true;}
      if(mode==='edit')await second.replace('note',current,{...current,text:'valid edit'});
      const after=await second.get('note');first.lock();second.lock();results.push({mode,rejected,staleRejected,current,after});
    }return results;
  });
  expect(results).toEqual([
    {mode:'edit',rejected:true,staleRejected:true,current:{text:'other edit',metadata:'retained'},after:{text:'valid edit',metadata:'retained'}},
    {mode:'delete',rejected:true,staleRejected:true,current:null,after:null}
  ]);
});

test('deleting a stale memory cannot remove a concurrent change or replacement',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const results=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js'),password='correct horse battery staple',results=[];
    for(const mode of ['edit','replace','delete']){
      const first=await createMemoryVault(mode,password);await first.put('note',{text:'original'});const second=await unlockMemoryVault(mode,password),expected=await first.get('note');
      let release,started;const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;}),subtle=crypto.subtle,original=subtle.decrypt;
      Object.defineProperty(subtle,'decrypt',{configurable:true,value:function(...args){delete subtle.decrypt;started();return gate.then(()=>original.apply(this,args));}});
      let rejected=false;try{
        const pending=first.deleteIfUnchanged('note',expected).then(()=>false,()=>true);await entered;
        if(mode==='edit')await second.put('note',{text:'changed'});else if(mode==='replace'){await second.delete('note');await second.put('note',{text:'original'});}else await second.delete('note');
        release();rejected=await pending;
      }finally{release();delete subtle.decrypt;}
      const current=await second.get('note');let staleRejected=false;
      if(mode==='edit')try{await first.deleteIfUnchanged('note',expected);}catch{staleRejected=true;}
      if(current)await second.deleteIfUnchanged('note',current);const after=await second.get('note');first.lock();second.lock();
      results.push({mode,rejected,staleRejected,current,after});
    }return results;
  });
  expect(results).toEqual([
    {mode:'edit',rejected:true,staleRejected:true,current:{text:'changed'},after:null},
    {mode:'replace',rejected:true,staleRejected:false,current:{text:'original'},after:null},
    {mode:'delete',rejected:true,staleRejected:false,current:null,after:null}
  ]);
});

test('passphrase rotation preserves records and rejects old-key writes atomically',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));
  await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js');
    const oldPassword='correct horse battery staple',newPassword='a different long passphrase';
    const first=await createMemoryVault('alice',oldPassword);await first.put('one',{text:'preserved'});const oldTab=await unlockMemoryVault('alice',oldPassword);
    await first.changePassphrase(newPassword);const current=await first.get('one');
    let staleWrite=false,staleDelete=false;try{await oldTab.put('two',{text:'must not write'});}catch{staleWrite=true;}try{await oldTab.delete('one');}catch{staleDelete=true;}
    oldTab.lock();first.lock();let oldRejected=false;try{await unlockMemoryVault('alice',oldPassword);}catch{oldRejected=true;}
    const reopened=await unlockMemoryVault('alice',newPassword),after=await reopened.get('one'),missing=await reopened.get('two');reopened.lock();
    const corrupt=await createMemoryVault('bob',oldPassword);await corrupt.put('good',{text:'safe'});await corrupt.put('bad',{text:'damaged'});
    const db=await new Promise((resolve,reject)=>{const req=indexedDB.open('watcher-memory-vault');req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
    await new Promise((resolve,reject)=>{const tx=db.transaction('records','readwrite'),store=tx.objectStore('records'),req=store.get(['bob','bad']);req.onsuccess=()=>{const record=req.result;record.ciphertext=new Uint8Array(32);store.put(record);};tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});db.close();
    let corruptionRejected=false;try{await corrupt.changePassphrase(newPassword);}catch{corruptionRejected=true;}const good=await corrupt.get('good');corrupt.lock();
    const stillOld=await unlockMemoryVault('bob',oldPassword);stillOld.lock();
    return {current,staleWrite,staleDelete,oldRejected,after,missing,corruptionRejected,good};
  });
  expect(result).toEqual({current:{text:'preserved'},staleWrite:true,staleDelete:true,oldRejected:true,after:{text:'preserved'},missing:null,corruptionRejected:true,good:{text:'safe'}});
});

test('locking during a committed rotation does not revive the vault key',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));
  await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js');
    const oldPassword='correct horse battery staple',newPassword='a different long passphrase';
    const vault=await createMemoryVault('race',oldPassword);await vault.put('one',{text:'preserved'});
    const other=await unlockMemoryVault('race',oldPassword);let notified;const changed=new Promise(resolve=>{notified=resolve;});other.onChange(notified);
    const original=IDBObjectStore.prototype.put;let lockedDuringCommit=false,message;
    IDBObjectStore.prototype.put=function(value,...args){const request=original.call(this,value,...args);if(this.name==='vaults'&&value.account==='race'){lockedDuringCommit=true;vault.lock();}return request;};
    try{await vault.changePassphrase(newPassword);}catch(error){message=error.message;}finally{IDBObjectStore.prototype.put=original;}
    let lockedError;try{await vault.listIds();}catch(error){lockedError=error.message;}
    const notification=await Promise.race([changed.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),2000))]);other.lock();
    let oldRejected=false;try{const old=await unlockMemoryVault('race',oldPassword);old.lock();}catch{oldRejected=true;}
    const reopened=await unlockMemoryVault('race',newPassword),record=await reopened.get('one');reopened.lock();
    return {lockedDuringCommit,message,lockedError,notification,oldRejected,record};
  });
  expect(result).toEqual({lockedDuringCommit:true,message:'Vault was locked after the passphrase changed; unlock with the new passphrase.',lockedError:'Vault is locked',notification:true,oldRejected:true,record:{text:'preserved'}});
});

test('passphrase rotation aborts if another instance adds, edits or deletes a record',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));
  await page.goto('/');
  const results=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js'),oldPassword='correct horse battery staple',newPassword='a different long passphrase',results=[];
    for(const mode of ['add','edit','delete']){
      const first=await createMemoryVault(mode,oldPassword);await first.put('one',{text:'original'});const second=await unlockMemoryVault(mode,oldPassword);
      let release,started;const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;}),subtle=crypto.subtle,original=subtle.deriveKey;
      Object.defineProperty(subtle,'deriveKey',{configurable:true,value:function(...args){started();return gate.then(()=>original.apply(this,args));}});
      let rejected=false;
      try{
        const pending=first.changePassphrase(newPassword).then(()=>false,()=>true);await entered;
        if(mode==='add')await second.put('two',{text:'added'});else if(mode==='edit')await second.put('one',{text:'edited'});else await second.delete('one');
        release();rejected=await pending;
      }finally{release();delete subtle.deriveKey;}
      const one=await first.get('one'),two=await first.get('two');first.lock();second.lock();
      let newRejected=false;try{const unexpected=await unlockMemoryVault(mode,newPassword);unexpected.lock();}catch{newRejected=true;}
      const old=await unlockMemoryVault(mode,oldPassword);old.lock();results.push({mode,rejected,newRejected,one,two});
    }
    return results;
  });
  expect(results).toEqual([
    {mode:'add',rejected:true,newRejected:true,one:{text:'original'},two:{text:'added'}},
    {mode:'edit',rejected:true,newRejected:true,one:{text:'edited'},two:null},
    {mode:'delete',rejected:true,newRejected:true,one:null,two:null}
  ]);
});

test('concurrent vault writes respect the backup record limit',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));
  await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js');
    const password='correct horse battery staple',first=await createMemoryVault('alice',password),second=await unlockMemoryVault('alice',password);
    const db=await new Promise((resolve,reject)=>{const req=indexedDB.open('watcher-memory-vault');req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
    await new Promise((resolve,reject)=>{const tx=db.transaction('records','readwrite'),store=tx.objectStore('records');for(let i=0;i<999;i++)store.add({account:'alice',id:`fixture-${i}`,iv:new Uint8Array(12),ciphertext:new Uint8Array(16)});tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});db.close();
    const writes=await Promise.allSettled([first.put('first',{text:'one'}),second.put('second',{text:'two'})]);
    const ids=await first.listIds(),winner=writes[0].status==='fulfilled'?'first':'second';
    await first.put(winner,{text:'replacement'});const replacement=await second.get(winner);
    const large=await createMemoryVault('bob',password),db2=await new Promise((resolve,reject)=>{const req=indexedDB.open('watcher-memory-vault');req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
    await new Promise((resolve,reject)=>{const tx=db2.transaction('records','readwrite');tx.objectStore('records').put({account:'bob',id:'large',iv:new Uint8Array(12),ciphertext:new Uint8Array(5*1024*1024)});tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});db2.close();
    let sizeRejected=false;try{await large.put('new',{text:'exceeds limit'});}catch{sizeRejected=true;}
    await large.delete('large');await large.put('new',{text:'after deletion'});const afterDeletion=await large.get('new');
    first.lock();second.lock();large.lock();
    return {statuses:writes.map(x=>x.status).sort(),count:ids.length,replacement,sizeRejected,afterDeletion};
  });
  expect(result).toEqual({statuses:['fulfilled','rejected'],count:1000,replacement:{text:'replacement'},sizeRejected:true,afterDeletion:{text:'after deletion'}});
});

test('vault reset is atomic, account-scoped and invalidates old instances after restore',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault,restoreMemoryVault,resetMemoryVault}=await import('/memory-vault-test-module.js'),password='correct horse battery staple';
    const first=await createMemoryVault('alice',password);await first.put('one',{text:'original'});const backup=await first.exportBackup();
    const old=await unlockMemoryVault('alice',password),other=await createMemoryVault('bob',password);await other.put('other',{text:'other account'});
    const original=IDBObjectStore.prototype.delete;let aborted=false;
    IDBObjectStore.prototype.delete=function(...args){const request=original.apply(this,args);if(this.name==='records')this.transaction.abort();return request;};
    try{await resetMemoryVault('alice');}catch{aborted=true;}finally{IDBObjectStore.prototype.delete=original;}
    const afterAbort=await first.get('one');let notified;const changed=new Promise(resolve=>{notified=resolve;});old.onChange(notified);
    await resetMemoryVault('alice');const notification=await Promise.race([changed.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),2000))]);
    let rejectedAfterReset=false;try{await old.put('late',{text:'must not persist'});}catch{rejectedAfterReset=true;}
    const otherValue=await other.get('other');let notifiedRestore;const restoredNotice=new Promise(resolve=>{notifiedRestore=resolve;});old.onChange(notifiedRestore);
    await restoreMemoryVault('alice',password,backup);const restoreNotification=await Promise.race([restoredNotice.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),2000))]);
    let rejectedAfterRestore=false;try{await old.put('late',{text:'must not persist'});}catch{rejectedAfterRestore=true;}
    let deleteRejected=false;try{await old.delete('one');}catch{deleteRejected=true;}
    const restored=await unlockMemoryVault('alice',password),value=await restored.get('one'),late=await restored.get('late');
    first.lock();old.lock();other.lock();restored.lock();return {aborted,afterAbort,notification,restoreNotification,rejectedAfterReset,rejectedAfterRestore,deleteRejected,otherValue,value,late};
  });
  expect(result).toEqual({aborted:true,afterAbort:{text:'original'},notification:true,restoreNotification:true,rejectedAfterReset:true,rejectedAfterRestore:true,deleteRejected:true,otherValue:{text:'other account'},value:{text:'original'},late:null});
});

test('new vault passphrases reject malformed Unicode without blocking legacy unlock or restore',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault,restoreMemoryVault,resetMemoryVault}=await import('/memory-vault-test-module.js');
    const legacy='legacy-passphrase-\ud800',equivalent='legacy-passphrase-\ufffd';let createRejected=false,rotationRejected=false;
    try{await createMemoryVault('bad',legacy);}catch(error){createRejected=/Unicode/.test(error.message);}
    const original=await createMemoryVault('legacy',equivalent);await original.put('one',{text:'preserved'});const backup=await original.exportBackup();original.lock();
    const unlocked=await unlockMemoryVault('legacy',legacy);try{await unlocked.changePassphrase(legacy);}catch(error){rotationRejected=/Unicode/.test(error.message);}const before=await unlocked.get('one');unlocked.lock();
    await resetMemoryVault('legacy');await restoreMemoryVault('legacy',legacy,backup);const restored=await unlockMemoryVault('legacy',legacy),after=await restored.get('one');
    await restored.changePassphrase('new-passphrase-👩‍💻');restored.lock();const fresh=await unlockMemoryVault('legacy','new-passphrase-👩‍💻'),final=await fresh.get('one');fresh.lock();
    return {createRejected,rotationRejected,before,after,final};
  });
  expect(result).toEqual({createRejected:true,rotationRejected:true,before:{text:'preserved'},after:{text:'preserved'},final:{text:'preserved'}});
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


test('vault commits remain usable when cross-tab notifications fail',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const original=window.BroadcastChannel,{createMemoryVault,unlockMemoryVault,resetMemoryVault,restoreMemoryVault}=await import('/memory-vault-test-module.js'),password='correct horse battery staple';
    try{
      window.BroadcastChannel=class {constructor(){throw new Error('blocked');}};
      const first=await createMemoryVault('blocked',password);await first.put('one',{text:'saved despite blocked channel'});const backup=await first.exportBackup();first.lock();
      await resetMemoryVault('blocked');await restoreMemoryVault('blocked',password,backup);const restored=await unlockMemoryVault('blocked',password),one=await restored.get('one');restored.lock();
      window.BroadcastChannel=class {postMessage(){throw new Error('blocked');}close(){throw new Error('blocked');}addEventListener(){}removeEventListener(){}};
      const second=await createMemoryVault('broken',password);await second.put('one',{text:'saved despite post failure'});await second.changePassphrase('a different long passphrase');const two=await second.get('one');second.lock();
      const reopened=await unlockMemoryVault('broken','a different long passphrase'),again=await reopened.get('one');await reopened.delete('one');reopened.lock();
      return {one,two,again};
    }finally{window.BroadcastChannel=original;}
  });
  expect(result).toEqual({one:{text:'saved despite blocked channel'},two:{text:'saved despite post failure'},again:{text:'saved despite post failure'}});
});


test('writes committing after lock notify other instances and locked listings do not return',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const results=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js'),password='correct horse battery staple',results=[];
    for(const mode of ['put','replace','delete','deleteIfUnchanged','deleteManyIfUnchanged']){
      const vault=await createMemoryVault(mode,password);await vault.put('note',{text:'before'});if(mode==='deleteManyIfUnchanged')await vault.put('second',{text:'also before'});
      const other=await unlockMemoryVault(mode,password);let notified;const changed=new Promise(resolve=>{notified=resolve;});other.onChange(notified);
      const method=mode==='put'||mode==='replace'?'put':'delete',original=IDBObjectStore.prototype[method];let locked=false;
      IDBObjectStore.prototype[method]=function(...args){const request=original.apply(this,args);if(this.name==='records'&&!locked){locked=true;vault.lock();}return request;};
      try{
        if(mode==='put')await vault.put('note',{text:'after'});
        else if(mode==='replace')await vault.replace('note',{text:'before'},{text:'after'});
        else if(mode==='delete')await vault.delete('note');
        else if(mode==='deleteIfUnchanged')await vault.deleteIfUnchanged('note',{text:'before'});
        else await vault.deleteManyIfUnchanged([{id:'note',value:{text:'before'}},{id:'second',value:{text:'also before'}}]);
      }finally{IDBObjectStore.prototype[method]=original;}
      const notifiedAfterCommit=await Promise.race([changed.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),2000))]);
      const value=await other.get('note'),second=mode==='deleteManyIfUnchanged'?await other.get('second'):undefined;other.lock();results.push({mode,locked,notifiedAfterCommit,value,...(mode==='deleteManyIfUnchanged'?{second}:{})});
    }
    const listing=await createMemoryVault('listing',password);await listing.put('one',{text:'private'});
    const pending=listing.listIds().then(()=>false,error=>/locked/.test(error.message));listing.lock();const listingRejected=await pending;
    return {results,listingRejected};
  });
  expect(results).toEqual({results:[
    {mode:'put',locked:true,notifiedAfterCommit:true,value:{text:'after'}},
    {mode:'replace',locked:true,notifiedAfterCommit:true,value:{text:'after'}},
    {mode:'delete',locked:true,notifiedAfterCommit:true,value:null},
    {mode:'deleteIfUnchanged',locked:true,notifiedAfterCommit:true,value:null},
    {mode:'deleteManyIfUnchanged',locked:true,notifiedAfterCommit:true,value:null,second:null}
  ],listingRejected:true});
});

test('batch imports are encrypted, atomic and reject collisions and key changes',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault}=await import('/memory-vault-test-module.js'),vault=await createMemoryVault('batch','correct horse battery staple');
    await vault.put('existing',{text:'existing'});await vault.putNewMany([{id:'one',value:{text:'private first'}},{id:'two',value:{text:'private second'}}]);
    let collision=false;try{await vault.putNewMany([{id:'new',value:{text:'new'}},{id:'existing',value:{text:'overwrite'}}]);}catch{collision=true;}
    let duplicate=false;try{await vault.putNewMany([{id:'duplicate',value:{}},{id:'duplicate',value:{}}]);}catch{duplicate=true;}
    let overflow=false;try{await vault.putNewMany(Array.from({length:1000},(_,i)=>({id:`overflow-${i}`,value:{text:'x'}})));}catch{overflow=true;}
    const subtle=crypto.subtle,original=subtle.encrypt;let started,release;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
    Object.defineProperty(subtle,'encrypt',{configurable:true,value:function(...args){delete subtle.encrypt;started();return gate.then(()=>original.apply(this,args));}});
    let rotated=false;try{const pending=vault.putNewMany([{id:'late',value:{text:'old key'}}]).then(()=>false,()=>true);await ready;await vault.changePassphrase('another long vault passphrase');release();rotated=await pending;}finally{release();delete subtle.encrypt;}
    const ids=await vault.listIds(),existing=await vault.get('existing'),one=await vault.get('one'),two=await vault.get('two'),late=await vault.get('late');
    const db=await new Promise((resolve,reject)=>{const request=indexedDB.open('watcher-memory-vault');request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
    const stored=await new Promise((resolve,reject)=>{const request=db.transaction('records').objectStore('records').get(['batch','one']);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
    const plaintext=new TextDecoder().decode(stored.ciphertext).includes('private first');db.close();vault.lock();
    return {collision,duplicate,overflow,rotated,ids,existing,one,two,late,plaintext};
  });
  expect(result).toEqual({collision:true,duplicate:true,overflow:true,rotated:true,ids:['existing','one','two'],existing:{text:'existing'},one:{text:'private first'},two:{text:'private second'},late:null,plaintext:false});
});

test('in-flight writes, backups and rotations reject a same-instance key change',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js'),subtle=crypto.subtle;
    const pauseOnce=method=>{const original=subtle[method];let started,release;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});Object.defineProperty(subtle,method,{configurable:true,value:function(...args){delete subtle[method];started();return gate.then(()=>original.apply(this,args));}});return {ready,release,cleanup:()=>{release();delete subtle[method];}};};
    const vault=await createMemoryVault('race','original vault passphrase');await vault.put('existing',{text:'preserved'});
    let pause=pauseOnce('encrypt'),writeRejected;try{const pending=vault.put('late',{text:'old key'}).then(()=>false,()=>true);await pause.ready;await vault.changePassphrase('second vault passphrase');pause.release();writeRejected=await pending;}finally{pause.cleanup();}
    pause=pauseOnce('digest');let backupRejected;try{const pending=vault.exportBackup().then(()=>false,()=>true);await pause.ready;await vault.changePassphrase('third vault passphrase');pause.release();backupRejected=await pending;}finally{pause.cleanup();}
    const existing=await vault.get('existing'),late=await vault.get('late');vault.lock();const reopened=await unlockMemoryVault('race','third vault passphrase'),after=await reopened.get('existing');reopened.lock();
    const empty=await createMemoryVault('empty-race','original vault passphrase');pause=pauseOnce('deriveKey');let rotationRejected;try{const pending=empty.changePassphrase('losing vault passphrase').then(()=>false,()=>true);await pause.ready;await empty.changePassphrase('winning vault passphrase');pause.release();rotationRejected=await pending;}finally{pause.cleanup();}empty.lock();
    const winner=await unlockMemoryVault('empty-race','winning vault passphrase');winner.lock();let loserRejected=false;try{const loser=await unlockMemoryVault('empty-race','losing vault passphrase');loser.lock();}catch{loserRejected=true;}
    return {writeRejected,backupRejected,rotationRejected,loserRejected,existing,late,after};
  });
  expect(result).toEqual({writeRejected:true,backupRejected:true,rotationRejected:true,loserRejected:true,existing:{text:'preserved'},late:null,after:{text:'preserved'}});
});

test('an in-flight memory read rejects a same-instance passphrase change',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js');
    const vault=await createMemoryVault('read-race','original vault passphrase');await vault.put('note',{text:'preserved'});
    const subtle=crypto.subtle,original=subtle.decrypt;let started,release;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
    Object.defineProperty(subtle,'decrypt',{configurable:true,value:function(...args){delete subtle.decrypt;started();return gate.then(()=>original.apply(this,args));}});
    let rejected;try{const pending=vault.get('note').then(()=>false,error=>/key changed/.test(error.message));await ready;await vault.changePassphrase('replacement vault passphrase');release();rejected=await pending;}finally{release();delete subtle.decrypt;}
    const current=await vault.get('note');vault.lock();const reopened=await unlockMemoryVault('read-race','replacement vault passphrase'),saved=await reopened.get('note');reopened.lock();return {rejected,current,saved};
  });
  expect(result).toEqual({rejected:true,current:{text:'preserved'},saved:{text:'preserved'}});
});

test('unlock rejects a vault rotated while its passphrase is being checked',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-vault-test-module.js'),password='original vault passphrase';
    const vault=await createMemoryVault('unlock-race',password);await vault.put('note',{text:'preserved'});
    const subtle=crypto.subtle,original=subtle.decrypt;let started,release;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
    Object.defineProperty(subtle,'decrypt',{configurable:true,value:function(...args){delete subtle.decrypt;started();return gate.then(()=>original.apply(this,args));}});
    let rejected;try{const pending=unlockMemoryVault('unlock-race',password).then(v=>{v.lock();return false;},error=>/key changed/.test(error.message));await ready;await vault.changePassphrase('replacement vault passphrase');release();rejected=await pending;}finally{release();delete subtle.decrypt;vault.lock();}
    const reopened=await unlockMemoryVault('unlock-race','replacement vault passphrase'),value=await reopened.get('note');reopened.lock();return {rejected,value};
  });
  expect(result).toEqual({rejected:true,value:{text:'preserved'}});
});

test('a blocked vault database open closes a late successful connection',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault}=await import('/memory-vault-test-module.js');let closed=false,finish;
    const late=new Promise(resolve=>{finish=resolve;});
    Object.defineProperty(indexedDB,'open',{configurable:true,value:()=>{const request={};setTimeout(()=>{request.onblocked();request.result={close(){closed=true;}};request.onsuccess();finish();},0);return request;}});
    try{const rejected=await createMemoryVault('blocked','a valid long passphrase').then(()=>false,error=>/blocked/.test(error.message));await late;return {rejected,closed};}finally{delete indexedDB.open;}
  });
  expect(result).toEqual({rejected:true,closed:true});
});

test('vault version changes close the connection and lock the instance',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-vault-test-module.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault}=await import('/memory-vault-test-module.js'),vault=await createMemoryVault('upgrade','a valid long passphrase');
    await vault.put('note',{text:'preserved'});let notified=false;vault.onChange(()=>{notified=true;});
    const upgraded=await new Promise((resolve,reject)=>{const request=indexedDB.open('watcher-memory-vault',2);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);request.onblocked=()=>reject(new Error('Upgrade remained blocked'));});
    upgraded.close();const locked=await vault.get('note').then(()=>false,error=>/locked/.test(error.message));return {notified,locked};
  });
  expect(result).toEqual({notified:true,locked:true});
});

test('reviewed memory deletion is atomic against concurrent edits and preserves other accounts',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-bulk-delete-test.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-bulk-delete-test.js'),password='correct horse battery staple';
    const first=await createMemoryVault('alice',password),second=await unlockMemoryVault('alice',password),other=await createMemoryVault('bob',password);
    await first.putNewMany([{id:'one',value:{text:'first'}},{id:'two',value:{text:'second'}},{id:'keep',value:{text:'keep'}}]);await other.put('one',{text:'other account'});
    const entries=[{id:'one',value:await first.get('one')},{id:'two',value:await first.get('two')}];
    let release,started,calls=0;const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;}),subtle=crypto.subtle,original=subtle.decrypt;
    Object.defineProperty(subtle,'decrypt',{configurable:true,value:function(...args){calls++;if(calls===2){started();return gate.then(()=>original.apply(this,args));}return original.apply(this,args);}});
    let conflict=false;try{const pending=first.deleteManyIfUnchanged(entries).then(()=>false,()=>true);await entered;await second.put('one',{text:'changed'});release();conflict=await pending;}finally{release();delete subtle.decrypt;}
    const afterConflict=[await second.get('one'),await second.get('two')];
    let duplicateRejected=false;try{await first.deleteManyIfUnchanged([{id:'two',value:entries[1].value},{id:'two',value:entries[1].value}]);}catch{duplicateRejected=true;}
    await first.deleteManyIfUnchanged([{id:'one',value:afterConflict[0]},{id:'two',value:afterConflict[1]}]);
    const afterSuccess=[await second.get('one'),await second.get('two'),await second.get('keep'),await other.get('one')];first.lock();second.lock();other.lock();
    return {conflict,afterConflict,duplicateRejected,afterSuccess};
  });
  expect(result).toEqual({conflict:true,afterConflict:[{text:'changed'},{text:'second'}],duplicateRejected:true,afterSuccess:[null,null,{text:'keep'},{text:'other account'}]});
});

test('reviewed deletion rejects a concurrent passphrase rotation without deleting any memory',async({page})=>{
  const source=await readFile(new URL('../web/memory-vault.js',import.meta.url),'utf8');
  await page.route('**/memory-delete-rotation-test.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createMemoryVault,unlockMemoryVault}=await import('/memory-delete-rotation-test.js'),password='correct horse battery staple',next='another long vault passphrase';
    const first=await createMemoryVault('alice',password),second=await unlockMemoryVault('alice',password);
    await first.putNewMany([{id:'one',value:{text:'first'}},{id:'two',value:{text:'second'}}]);
    const entries=[{id:'one',value:await first.get('one')},{id:'two',value:await first.get('two')}];
    let release,started,calls=0;const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;}),subtle=crypto.subtle,original=subtle.decrypt;
    Object.defineProperty(subtle,'decrypt',{configurable:true,value:function(...args){calls++;if(calls===2){delete subtle.decrypt;started();return gate.then(()=>original.apply(this,args));}return original.apply(this,args);}});
    let rejected=false;try{const pending=first.deleteManyIfUnchanged(entries).then(()=>false,()=>true);await entered;await second.changePassphrase(next);release();rejected=await pending;}finally{release();delete subtle.decrypt;}
    const records=[await second.get('one'),await second.get('two')];first.lock();second.lock();
    const reopened=await unlockMemoryVault('alice',next),after=[await reopened.get('one'),await reopened.get('two')];reopened.lock();return {rejected,records,after};
  });
  expect(result).toEqual({rejected:true,records:[{text:'first'},{text:'second'}],after:[{text:'first'},{text:'second'}]});
});
