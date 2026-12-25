import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';

test('conversation snapshots reject stale writes and deletes transactionally',async({page})=>{
  const source=await readFile(new URL('../web/storage.js',import.meta.url),'utf8');
  await page.route('**/conversation-storage-test.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {saveChat,listChats,deleteChat}=await import('/conversation-storage-test.js');
    const original={id:'transaction-fixture',userId:'fixture-user',title:'First',updated:1,messages:[]};
    await saveChat(original,null);const left={...original,title:'Left',updated:2},right={...original,title:'Right',updated:3};
    const writes=await Promise.allSettled([saveChat(left,original),saveChat(right,original)]);
    const current=(await listChats('fixture-user'))[0];let staleDelete=false;
    try{await deleteChat('fixture-user',original.id,original);}catch(error){staleDelete=error.code==='CHAT_CONFLICT';}
    const kept=(await listChats('fixture-user'))[0];const removed=await deleteChat('fixture-user',original.id,current);
    return {fulfilled:writes.filter(item=>item.status==='fulfilled').length,conflicts:writes.filter(item=>item.status==='rejected'&&item.reason.code==='CHAT_CONFLICT').length,staleDelete,kept:kept.title,removed};
  });
  expect(result.fulfilled).toBe(1);expect(result.conflicts).toBe(1);expect(result.staleDelete).toBe(true);expect(['Left','Right']).toContain(result.kept);expect(result.removed).toBe(true);
});

test('blocked conversation database opens fail and can be retried',async({page})=>{
  const source=await readFile(new URL('../web/storage.js',import.meta.url),'utf8');
  await page.route('**/conversation-blocked-test.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    let closed=false,finish;const late=new Promise(resolve=>{finish=resolve;});
    Object.defineProperty(indexedDB,'open',{configurable:true,value:()=>{const request={};setTimeout(()=>{request.onblocked();request.result={close(){closed=true;}};request.onsuccess();finish();},0);return request;}});
    try{
      const {listChats}=await import('/conversation-blocked-test.js');
      const rejected=await listChats('fixture-user').then(()=>false,error=>/blocked/.test(error.message));await late;delete indexedDB.open;
      const retried=await listChats('fixture-user');return {rejected,closed,retried:Array.isArray(retried)};
    }finally{delete indexedDB.open;}
  });
  expect(result).toEqual({rejected:true,closed:true,retried:true});
});

test('conversation import rejects collisions without partial writes or cross-account overwrite',async({page})=>{
  const source=await readFile(new URL('../web/storage.js',import.meta.url),'utf8');
  await page.route('**/conversation-import-test.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {saveChat,listChats,importChats}=await import('/conversation-import-test.js');
    const own={id:'own',userId:'alice',title:'Own',updated:1,messages:[]},other={id:'other',userId:'bob',title:'Other',updated:1,messages:[]};
    await saveChat(own,null);await saveChat(other,null);
    const batch=[{id:'new',userId:'alice',title:'New',updated:2,messages:[]},{id:'other',userId:'alice',title:'Overwrite',updated:3,messages:[]}];
    const rejected=await importChats(batch).then(()=>false,()=>true),alice=await listChats('alice'),bob=await listChats('bob');
    return {rejected,alice:alice.map(chat=>chat.title),bob:bob.map(chat=>chat.title)};
  });
  expect(result).toEqual({rejected:true,alice:['Own'],bob:['Other']});
});


test('legacy conversation storage upgrades and lists only the requested account',async({page})=>{
  const source=await readFile(new URL('../web/storage.js',import.meta.url),'utf8');await page.route('**/conversation-migration-test.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const legacy=await new Promise((resolve,reject)=>{const request=indexedDB.open('watcher-local',1);request.onupgradeneeded=()=>request.result.createObjectStore('conversations',{keyPath:'id'});request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
    await new Promise((resolve,reject)=>{const tx=legacy.transaction('conversations','readwrite'),store=tx.objectStore('conversations');store.add({id:'a1',userId:'alice',title:'Older',updated:1,messages:[{role:'user',content:'private alice'}]});store.add({id:'a2',userId:'alice',title:'Newer',updated:2,messages:[]});store.add({id:'b1',userId:'bob',title:'Bob',updated:3,messages:[{role:'user',content:'private bob'}]});tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});legacy.close();
    const {listChats}=await import('/conversation-migration-test.js'),alice=await listChats('alice'),bob=await listChats('bob');const invalid=await listChats('').then(()=>false,()=>true);
    const upgraded=await new Promise((resolve,reject)=>{const request=indexedDB.open('watcher-local');request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});const version=upgraded.version,indexed=upgraded.transaction('conversations').objectStore('conversations').indexNames.contains('byUserId');upgraded.close();
    return {version,indexed,alice:alice.map(chat=>chat.title),aliceText:alice[1].messages[0].content,bob:bob.map(chat=>chat.title),invalid};
  });
  expect(result).toEqual({version:2,indexed:true,alice:['Newer','Older'],aliceText:'private alice',bob:['Bob'],invalid:true});
});

test('a real blocked legacy upgrade aborts safely and succeeds on retry',async({page})=>{
  const source=await readFile(new URL('../web/storage.js',import.meta.url),'utf8');await page.route('**/conversation-real-blocked-test.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:source}));await page.goto('/');
  const result=await page.evaluate(async()=>{
    const legacy=await new Promise((resolve,reject)=>{const request=indexedDB.open('watcher-local',1);request.onupgradeneeded=()=>request.result.createObjectStore('conversations',{keyPath:'id'});request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
    await new Promise((resolve,reject)=>{const tx=legacy.transaction('conversations','readwrite');tx.objectStore('conversations').add({id:'old',userId:'alice',title:'Retained',updated:1,messages:[{role:'user',content:'preserved'}]});tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});
    const {listChats}=await import('/conversation-real-blocked-test.js');
    const blocked=await listChats('alice').then(()=>false,error=>/blocked/.test(error.message));legacy.close();
    // This open is queued after the abandoned upgrade and observes its rollback.
    const afterAbort=await new Promise((resolve,reject)=>{const request=indexedDB.open('watcher-local');request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
    const versionAfterAbort=afterAbort.version,inspection=afterAbort.transaction('conversations'),hadIndex=inspection.objectStore('conversations').indexNames.contains('byUserId');
    await new Promise((resolve,reject)=>{inspection.oncomplete=resolve;inspection.onabort=()=>reject(inspection.error);});afterAbort.close();
    const chats=await listChats('alice');return {blocked,versionAfterAbort,hadIndex,title:chats[0]?.title,text:chats[0]?.messages[0]?.content};
  });
  expect(result).toEqual({blocked:true,versionAfterAbort:1,hadIndex:false,title:'Retained',text:'preserved'});
});
