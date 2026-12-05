import test from 'node:test';
import assert from 'node:assert/strict';
import {recallExcerpt,recallMessages} from '../web/recall-search.js';

test('recall centers long excerpts on the keyword and marks omitted text',()=>{
  const content='a'.repeat(2000)+'NEEDLE'+'b'.repeat(2000);
  const excerpt=recallExcerpt(content,['needle']);
  assert.equal(excerpt.text.length,1200);assert.ok(excerpt.text.includes('NEEDLE'));
  assert.equal(excerpt.before,true);assert.equal(excerpt.after,true);
  assert.deepEqual(recallExcerpt('short',['missing']),{text:'short',before:false,after:false});
});
test('recall offers matching messages, with a fallback for title-only matches',()=>{
  const chat={messages:[{role:'user',content:'first match'},{role:'assistant',content:'unrelated'},{role:'user',content:'second MATCH'}]};
  assert.deepEqual(recallMessages(chat,['match']).map(x=>x.message.content),['first match','second MATCH']);
  assert.equal(recallMessages(chat,['title-only'])[0].message.content,'first match');
  assert.deepEqual(recallMessages({messages:[]},['anything']),[]);
});
