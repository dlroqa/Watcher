import test from 'node:test';
import assert from 'node:assert/strict';
import {searchChats} from '../web/search.js';

test('keyword search matches all terms across titles and messages without mutating history',()=>{
  const chats=[{id:'a',title:'Garden notes',messages:[{content:'Plant tomatoes'}]},{id:'b',title:'Other',messages:[{content:'Tomato soup'}]}];
  assert.deepEqual(searchChats(chats,' GARDEN  tomato ').map(chat=>chat.id),['a']);
  assert.deepEqual(searchChats(chats,'tomato').map(chat=>chat.id),['a','b']);
  assert.deepEqual(searchChats(chats,'missing'),[]);
  assert.equal(searchChats(chats,'  '),chats);
});
