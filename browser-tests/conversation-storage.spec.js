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
