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

test('recall excerpt boundaries do not split supplementary characters',()=>{
  const start=recallExcerpt('aa😀xneedle trailing',['needle'],6);
  assert.equal(start.text,'xneed');assert.equal(start.before,true);assert.equal(start.after,true);assert.equal(start.text.isWellFormed(),true);
  const end=recallExcerpt('aaaaa😀tail',['missing'],6);
  assert.equal(end.text,'aaaaa');assert.equal(end.before,false);assert.equal(end.after,true);assert.equal(end.text.isWellFormed(),true);
  const full=recallExcerpt('hello😀',['hello']);assert.equal(full.text,'hello😀');assert.equal(full.after,false);
});


test('recall excerpts map expanded lowercase text back to the original match',()=>{
  const content='İ'.repeat(700)+'needle'+'x'.repeat(900);
  const excerpt=recallExcerpt(content,['needle']);
  assert.ok(excerpt.text.includes('needle'));assert.equal(excerpt.before,true);assert.equal(excerpt.after,true);
});
