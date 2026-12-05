import test from 'node:test';
import assert from 'node:assert/strict';
import {validateImport} from '../web/import.js';

test('imports validate data and create new account-scoped copies',()=>{
  const data={format:'watcher-conversations',version:1,conversations:[{id:'original',userId:'someone-else',title:'Chat',updated:123,messages:[{role:'user',content:'hello',extra:'ignored'}]}]};
  assert.deepEqual(validateImport(data,'new-user',()=> 'new-id'),[{id:'new-id',userId:'new-user',title:'Chat',updated:123,messages:[{role:'user',content:'hello'}]}]);
  assert.throws(()=>validateImport({...data,version:2},'user'));
  assert.throws(()=>validateImport({...data,conversations:[{...data.conversations[0],messages:[{role:'system',content:'x'}]}]},'user'));
  const incomplete={...data,conversations:[{...data.conversations[0],messages:[{role:'assistant',content:'partial',status:'incomplete'}]}]};
  assert.equal(validateImport(incomplete,'user',()=> 'id')[0].messages[0].status,'incomplete');
  assert.throws(()=>validateImport({...data,conversations:[{...data.conversations[0],messages:[{role:'user',content:'x',status:'incomplete'}]}]},'user'));
});
