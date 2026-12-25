import test from 'node:test';
import assert from 'node:assert/strict';
import {sortMemories} from '../web/memory-sort.js';

test('memory browsing sorts valid device times with missing times last and stable ties',()=>{
  const items=[{id:'b',text:'Beta',value:{createdAt:20,updatedAt:40}},{id:'a',text:'alpha',value:{createdAt:10}},{id:'c',text:'café',value:{}},{id:'d',text:'Cafe\u0301',value:{createdAt:20,updatedAt:-1}}];
  const ids=mode=>sortMemories(items,mode).map(item=>item.id);
  assert.deepEqual(ids('stored'),['b','a','c','d']);assert.deepEqual(ids('saved-newest'),['b','d','a','c']);
  assert.deepEqual(ids('saved-oldest'),['a','b','d','c']);assert.deepEqual(ids('changed-newest'),['b','d','a','c']);
  assert.deepEqual(ids('text'),['a','b','c','d']);assert.deepEqual(items.map(item=>item.id),['b','a','c','d']);
  assert.throws(()=>sortMemories(items,'invalid'),/sort/);
});
