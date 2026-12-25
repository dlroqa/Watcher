import test from 'node:test';
import assert from 'node:assert/strict';
import {buildSemanticIndex} from '../packages/core/semantic-index.mjs';

// Fixed vectors model a local adapter; these fixtures do not claim semantic quality.
const adapter={model:'fixture-v1',dimensions:2,embed:async(text)=>text.includes('garden')?[1,0]:text.includes('plants')?[0.9,0.1]:[0,1]};
test('a scoped index combines semantic and keyword matches and can be disposed',async()=>{
  const index=await buildSemanticIndex({scope:'account-a',adapter,documents:[{id:'a',text:'garden notes'},{id:'b',text:'plants outside'},{id:'c',text:'weather forecast'}]});
  assert.equal(index.size,3);
  assert.deepEqual((await index.search('garden')).map(x=>x.id),['a','b']);
  index.dispose();assert.equal(index.size,0);await assert.rejects(index.search('garden'),/disposed/);
});
test('semantic index optionally returns qualifying signal details',async()=>{
  const index=await buildSemanticIndex({scope:'a',adapter,documents:[{id:'a',text:'garden notes'},{id:'b',text:'plants outside'}]});
  const basic=await index.search('garden'),detailed=await index.search('garden',{includeDetails:true});
  assert.deepEqual(detailed.map(({id,score})=>({id,score})),basic);
  assert.equal(detailed[0].keywordCoverage,1);assert.equal(detailed[0].semanticSimilarity,1);assert.equal(detailed[1].keywordCoverage,null);assert.ok(detailed[1].semanticSimilarity>0.9);
  await assert.rejects(index.search('garden',{includeDetails:'yes'}),/detail option/);index.dispose();
});
test('index validates vectors, document identities and cancellation',async()=>{
  await assert.rejects(buildSemanticIndex({scope:'a',adapter,documents:[{id:'x',text:'garden'},{id:'x',text:'plants'}]}),/document/);
  await assert.rejects(buildSemanticIndex({scope:'a',adapter:{...adapter,embed:async()=>[0,0]},documents:[{id:'x',text:'garden'}]}),/embedding/);
  const controller=new AbortController();controller.abort();
  await assert.rejects(buildSemanticIndex({scope:'a',adapter,documents:[],signal:controller.signal}),/cancelled/);
});
test('disposing or cancelling during embedding discards the pending result',async()=>{
  let release,started;const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;});
  const slow={...adapter,embed:async(text,{purpose})=>{if(purpose==='query'){started();await gate;}return [1,0];}};
  const index=await buildSemanticIndex({scope:'a',adapter:slow,documents:[{id:'x',text:'garden'}]});
  const pending=index.search('garden');await entered;index.dispose();release();await assert.rejects(pending,/disposed/);
  let unblock,ready;const wait=new Promise(resolve=>{unblock=resolve;}),running=new Promise(resolve=>{ready=resolve;});
  const controller=new AbortController(),task=buildSemanticIndex({scope:'a',documents:[{id:'x',text:'garden'}],signal:controller.signal,adapter:{...adapter,embed:async()=>{ready();await wait;return [1,0];}}});
  await running;controller.abort();unblock();await assert.rejects(task,/cancelled/);
});


test('cancelled embeddings are discarded before their vectors are inspected',async()=>{
  let start,release,reads=0;const ready=new Promise(resolve=>{start=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const vector=[1,0];Object.defineProperty(vector,0,{get(){reads++;return 1;}});
  const controller=new AbortController(),pending=buildSemanticIndex({scope:'a',documents:[{id:'x',text:'private'}],signal:controller.signal,adapter:{...adapter,embed:async()=>{start();await gate;return vector;}}});
  await ready;controller.abort();release();await assert.rejects(pending,/cancelled/);assert.equal(reads,0);
  let startQuery,releaseQuery;const queryReady=new Promise(resolve=>{startQuery=resolve;}),queryGate=new Promise(resolve=>{releaseQuery=resolve;});
  const index=await buildSemanticIndex({scope:'a',documents:[{id:'x',text:'private'}],adapter:{...adapter,embed:async(_text,{purpose})=>{if(purpose==='document')return [1,0];startQuery();await queryGate;return vector;}}});
  const query=index.search('private');await queryReady;index.dispose();releaseQuery();await assert.rejects(query,/disposed/);assert.equal(reads,0);
});

test('cancellation while validating documents prevents an empty index from being returned',async()=>{
  const controller=new AbortController(),documents=[];
  const config={scope:'a',documents,signal:controller.signal,adapter:{get model(){controller.abort();return 'fixture-v1';},dimensions:2,embed:async()=>[1,0]}};
  await assert.rejects(buildSemanticIndex(config),/cancelled/);
});

test('disposing an index signals the in-flight query adapter to stop',async()=>{
  let started,received;const ready=new Promise(resolve=>{started=resolve;});
  const local={...adapter,embed:async(_text,{purpose,signal})=>{
    if(purpose==='document')return [1,0];
    received=signal;started();return await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('adapter stopped')),{once:true}));
  }};
  const index=await buildSemanticIndex({scope:'a',adapter:local,documents:[{id:'x',text:'garden'}]});
  const pending=index.search('garden');await ready;index.dispose();assert.equal(received.aborted,true);await assert.rejects(pending,/adapter stopped/);assert.equal(index.size,0);
});

test('search cancellation is forwarded and a subsequent search can run',async()=>{
  let started,received;const ready=new Promise(resolve=>{started=resolve;});let calls=0;
  const local={...adapter,embed:async(_text,{purpose,signal})=>{
    if(purpose==='document'||++calls>1)return [1,0];
    received=signal;started();return await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('adapter stopped')),{once:true}));
  }};
  const index=await buildSemanticIndex({scope:'a',adapter:local,documents:[{id:'x',text:'garden'}]}),controller=new AbortController();
  const pending=index.search('garden',{signal:controller.signal});await ready;controller.abort();assert.equal(received.aborted,true);await assert.rejects(pending,/adapter stopped/);
  assert.equal((await index.search('garden'))[0].id,'x');index.dispose();
});


test('semantic threshold is validated before embedding and applied to search',async()=>{
  let queries=0;const local={...adapter,embed:async(text,options)=>{if(options.purpose==='query')queries++;return text==='weak'?[0.5,0.8660254]:[1,0];}};
  const index=await buildSemanticIndex({scope:'a',adapter:local,documents:[{id:'weak',text:'weak'},{id:'strong',text:'strong'}]});
  await assert.rejects(index.search('query',{minSemanticScore:2}),/threshold/);await assert.rejects(index.search('query',{minKeywordCoverage:2}),/coverage/);assert.equal(queries,0);
  assert.deepEqual((await index.search('query',{minSemanticScore:0.8})).map(item=>item.id),['strong']);assert.equal(queries,1);
  assert.deepEqual((await index.search('weak query',{minSemanticScore:0.8,minKeywordCoverage:1})).map(item=>item.id),['strong']);assert.equal(queries,2);index.dispose();
});


test('invalid limits and empty indexes never send query text to the adapter',async()=>{
  let calls=0;
  const local={...adapter,embed:async()=>{calls++;return [1,0];}};
  const populated=await buildSemanticIndex({scope:'a',adapter:local,documents:[{id:'a',text:'private memory'}]});
  assert.equal(calls,1);
  for(const limit of [0,1001,1.5,NaN,'10'])await assert.rejects(populated.search('private query',{limit}),/retrieval limit/);
  assert.equal(calls,1);
  const empty=await buildSemanticIndex({scope:'a',adapter:local,documents:[]});
  assert.deepEqual(await empty.search('private query'),[]);assert.equal(calls,1);
  await assert.rejects(empty.search('private query',{limit:0}),/retrieval limit/);
  empty.dispose();populated.dispose();
});

test('both-signal search filters semantic-only matches and rejects invalid mode before embedding',async()=>{
  let queries=0;const local={...adapter,embed:async(_text,{purpose})=>{if(purpose==='query')queries++;return [1,0];}};
  const index=await buildSemanticIndex({scope:'a',adapter:local,documents:[{id:'both',text:'garden notes'},{id:'semantic',text:'unrelated'}]});
  await assert.rejects(index.search('garden',{matchMode:'invalid'}),/match mode/);assert.equal(queries,0);
  assert.deepEqual((await index.search('garden',{matchMode:'both'})).map(item=>item.id),['both']);
  assert.deepEqual((await index.search('garden')).map(item=>item.id),['both','semantic']);index.dispose();
});

test('semantic search can retrieve a bounded full ranking with one query embedding',async()=>{
  let queries=0;const local={...adapter,embed:async(_text,{purpose})=>{if(purpose==='query')queries++;return [1,0];}};
  const documents=Array.from({length:120},(_,i)=>({id:`item-${String(i).padStart(3,'0')}`,text:'garden'}));
  const index=await buildSemanticIndex({scope:'a',adapter:local,documents});
  const results=await index.search('garden',{limit:1000,includeDetails:true});
  assert.equal(results.length,120);assert.equal(queries,1);assert.equal(results[0].id,'item-000');assert.equal(results[119].id,'item-119');
  index.dispose();
});

test('hybrid phrase mode matches text without additional embeddings',async()=>{
  let queries=0;const local={...adapter,embed:async(_text,{purpose})=>{if(purpose==='query')queries++;return [1,0];}};
  const index=await buildSemanticIndex({scope:'a',adapter:local,documents:[{id:'tokyo',text:'東京都の地図'},{id:'other',text:'unrelated'}]});
  await assert.rejects(index.search('東京',{keywordMode:'invalid'}),/keyword mode/);assert.equal(queries,0);
  const results=await index.search('東京',{keywordMode:'phrase',matchMode:'both',includeDetails:true});
  assert.deepEqual(results.map(item=>item.id),['tokyo']);assert.equal(results[0].keywordCoverage,1);assert.equal(queries,1);index.dispose();
});

test('reranking uses the last query vector and only selected indexed documents',async()=>{
  let queries=0;const local={model:'fixture',dimensions:2,embed:async(_text,{purpose})=>{if(purpose==='query')queries++;return [1,0];}};
  const index=await buildSemanticIndex({scope:'a',adapter:local,documents:[{id:'a',text:'garden'},{id:'b',text:'garden'},{id:'c',text:'other'}]});
  assert.throws(()=>index.rerank(['a']),/No semantic search/);
  await index.search('garden',{includeDetails:true});assert.equal(queries,1);
  const result=index.rerank(['b','c','missing']);assert.deepEqual(result.map(item=>item.id),['b','c']);assert.equal(queries,1);
  const direct=await buildSemanticIndex({scope:'a',adapter:local,documents:[{id:'b',text:'garden'},{id:'c',text:'other'}]});
  assert.deepEqual(result,await direct.search('garden',{includeDetails:true}));
  assert.deepEqual(index.rerank([]),[]);assert.throws(()=>index.rerank(['b','b']),/selection/);index.clearSearch();assert.throws(()=>index.rerank(['b']),/No semantic search/);assert.equal(index.size,3);index.dispose();assert.throws(()=>index.rerank(['b']),/disposed/);direct.dispose();
});

test('semantic search and local reranking preserve optional mark folding',async()=>{
  let queries=0;const local={model:'fixture',dimensions:2,embed:async(_text,{purpose})=>{if(purpose==='query')queries++;return [1,0];}};
  const index=await buildSemanticIndex({scope:'a',adapter:local,documents:[{id:'accent',text:'café'}]});
  await assert.rejects(index.search('cafe',{foldMarks:'yes'}),/folding/);assert.equal(queries,0);
  assert.deepEqual((await index.search('cafe',{foldMarks:true,matchMode:'both'})).map(item=>item.id),['accent']);
  assert.deepEqual(index.rerank(['accent']).map(item=>item.id),['accent']);assert.equal(queries,1);index.dispose();
});

test('clearing search state cancels an in-flight query and discards late vectors',async()=>{
  let started,release,received,reads=0;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const vector=[1,0];Object.defineProperty(vector,0,{get(){reads++;return 1;}});
  const local={model:'fixture',dimensions:2,embed:async(text,{purpose,signal})=>{
    if(purpose==='document'||text==='initial'||text==='after')return [1,0];
    received=signal;started();await gate;return vector;
  }};
  const index=await buildSemanticIndex({scope:'a',adapter:local,documents:[{id:'note',text:'fixture'}]});
  try{
    await index.search('initial');assert.equal(index.rerank(['note']).length,1);
    const pending=index.search('late');await ready;index.clearSearch();assert.equal(received.aborted,true);release();
    await assert.rejects(pending,/cancelled/);assert.equal(reads,0);assert.throws(()=>index.rerank(['note']),/No semantic search/);
    assert.equal((await index.search('after'))[0].id,'note');
  }finally{release();index.dispose();}
});


test('failed repeated search clears the previous reranking vector without discarding the index',async()=>{
  let fail=false;const adapter={model:'fixture',dimensions:2,embed:async(_text,{purpose})=>{if(purpose==='query'&&fail)throw new Error('fixture unavailable');return [1,0];}};
  const index=await buildSemanticIndex({scope:'a',adapter,documents:[{id:'note',text:'fixture'}]});
  try{await index.search('query');assert.equal(index.rerank(['note']).length,1);fail=true;await assert.rejects(index.search('query'),/fixture unavailable/);assert.throws(()=>index.rerank(['note']),/No semantic search/);assert.equal(index.size,1);fail=false;assert.equal((await index.search('query')).length,1);}finally{index.dispose();}
});
