import test from 'node:test';
import assert from 'node:assert/strict';
import {parseMemoryDocuments} from '../web/memory-documents.js';

const file=documents=>JSON.stringify({format:'watcher-memory-documents',version:1,documents});
const invalid=value=>assert.throws(()=>parseMemoryDocuments(value),/Invalid memory document file/);

test('plaintext import preserves text and incomplete warnings without trusting source IDs',()=>{
  const result=parseMemoryDocuments(file([
    {id:'original-id',text:'  café \u202eexample  ',sourceIncomplete:true},
    {id:'second',text:'second memory',sourceIncomplete:false}
  ]));
  assert.deepEqual(result,[{text:'  café \u202eexample  ',sourceIncomplete:true},{text:'second memory'}]);
  assert.ok(result.every(document=>!Object.hasOwn(document,'id')));
});

test('plaintext import rejects malformed envelopes and unsupported fields',()=>{
  for(const input of [null,42,'{',JSON.stringify(null),JSON.stringify([]),JSON.stringify({format:'other',version:1,documents:[{id:'a',text:'note'}]}),JSON.stringify({format:'watcher-memory-documents',version:2,documents:[{id:'a',text:'note'}]}),JSON.stringify({format:'watcher-memory-documents',version:1,documents:[{id:'a',text:'note'}],extra:true}),file([])])invalid(input);
  for(const document of [null,[],{id:'',text:'note'},{id:'a',text:'  '},{id:'a',text:'note',sourceIncomplete:'true'},{id:'a',text:'note',sourceImported:true},{id:'a',text:'note',extra:'private'}])invalid(file([document]));
  invalid(file([{id:'a',text:'first'},{id:'a',text:'second'}]));
  invalid('{"format":"watcher-memory-documents","version":1,"documents":[{"id":"a","text":"note","__proto__":{"polluted":true}}]}');
  assert.equal({}.polluted,undefined);
});

test('plaintext import enforces record, identifier, and document count limits',()=>{
  assert.equal(parseMemoryDocuments(file([{id:'x'.repeat(256),text:'x'.repeat(16000)}]))[0].text.length,16000);
  invalid(file([{id:'x'.repeat(257),text:'note'}]));
  invalid(file([{id:'a',text:'x'.repeat(16001)}]));
  const thousand=Array.from({length:1000},(_,i)=>({id:String(i),text:'note'}));
  assert.equal(parseMemoryDocuments(file(thousand)).length,1000);
  invalid(file([...thousand,{id:'overflow',text:'note'}]));
});

test('plaintext import rejects files over the UTF-8 byte limit',()=>{
  invalid('x'.repeat(10*1024*1024+1));
  // Fewer than 10 Mi UTF-16 code units, but more than 10 MiB encoded as UTF-8.
  invalid('é'.repeat(5*1024*1024+1));
});
