import test from 'node:test';
import assert from 'node:assert/strict';
import {hybridRetrieve} from '../packages/core/hybrid-retrieval.mjs';

const documents=[
  {id:'both',scope:'alice',text:'red garden',embeddingModel:'fixture-v1',embedding:[1,0]},
  {id:'words',scope:'alice',text:'red garden',embeddingModel:'fixture-v1',embedding:[0,1]},
  {id:'meaning',scope:'alice',text:'vegetable plot',embeddingModel:'fixture-v1',embedding:[0.9,0.1]},
  {id:'other',scope:'bob',text:'red garden',embeddingModel:'fixture-v1',embedding:[1,0]},
  {id:'different-model',scope:'alice',text:'unrelated',embeddingModel:'fixture-v2',embedding:[1,0]},
];
test('hybrid retrieval combines keyword and semantic ranks within the requested scope',()=>{
  const result=hybridRetrieve({documents,scope:'alice',query:'red garden',embedding:[1,0],embeddingModel:'fixture-v1'});
  assert.deepEqual(result.map(x=>x.id),['both','meaning','words']);
  assert.deepEqual(Object.keys(result[0]).sort(),['id','score']);
  assert.deepEqual(hybridRetrieve({documents,scope:'alice',query:'red garden'}).map(x=>x.id),['both','words']);
  assert.deepEqual(hybridRetrieve({documents,scope:'alice',query:'',embedding:[1,0],embeddingModel:'fixture-v1',limit:1}).map(x=>x.id),['both']);
});
test('optional match details expose only qualifying signals without changing rank',()=>{
  const input={documents,scope:'alice',query:'red garden',embedding:[1,0],embeddingModel:'fixture-v1'};
  const original=hybridRetrieve(input),detailed=hybridRetrieve({...input,includeDetails:true});
  assert.deepEqual(detailed.map(({id,score})=>({id,score})),original);
  assert.equal(detailed[0].keywordCoverage,1);assert.equal(detailed[0].semanticSimilarity,1);
  const words=detailed.find(item=>item.id==='words'),meaning=detailed.find(item=>item.id==='meaning');
  assert.equal(words.keywordCoverage,1);assert.equal(words.semanticSimilarity,null);assert.equal(meaning.keywordCoverage,null);assert.ok(meaning.semanticSimilarity>0.9);
  const filtered=hybridRetrieve({...input,includeDetails:true,minSemanticScore:1});assert.deepEqual(filtered.map(item=>item.id),['both','words']);
  assert.equal(filtered.find(item=>item.id==='words').semanticSimilarity,null);
  assert.throws(()=>hybridRetrieve({...input,includeDetails:'yes'}),/detail option/);
});

test('retrieval rejects malformed matching vectors and duplicate scoped IDs',()=>{
  const base={scope:'alice',query:'red',embedding:[1,0],embeddingModel:'fixture-v1'};
  assert.throws(()=>hybridRetrieve({...base,documents:[{id:'x',scope:'alice',text:'red',embeddingModel:'fixture-v1',embedding:[1]}]}),/embedding/);
  assert.throws(()=>hybridRetrieve({...base,documents:[documents[0],documents[0]]}),/document/);
  assert.throws(()=>hybridRetrieve({...base,embedding:[NaN,0],documents}),/embedding/);
  assert.deepEqual(hybridRetrieve({...base,documents:[{id:'x',scope:'bob',text:null,embeddingModel:'fixture-v1',embedding:[NaN]}]}),[]);
});
test('empty queries and cancellation do not produce results',()=>{
  assert.deepEqual(hybridRetrieve({documents,scope:'alice',query:'  '}),[]);
  const controller=new AbortController();controller.abort();
  assert.throws(()=>hybridRetrieve({documents,scope:'alice',query:'red',signal:controller.signal}),/cancelled/);
});


test('keyword retrieval matches canonical Unicode forms and keeps marks within words',()=>{
  const documents=[
    {id:'accent',scope:'alice',text:'Cafe\u0301 notes'},
    {id:'hindi',scope:'alice',text:'किताब की जानकारी'},
    {id:'plain',scope:'alice',text:'cafe notes'},
    {id:'other',scope:'bob',text:'café'},
  ];
  assert.deepEqual(hybridRetrieve({documents,scope:'alice',query:'CAFÉ'}).map(item=>item.id),['accent']);
  assert.deepEqual(hybridRetrieve({documents,scope:'alice',query:'किताब'}).map(item=>item.id),['hindi']);
  assert.deepEqual(hybridRetrieve({documents,scope:'alice',query:'cafe'}).map(item=>item.id),['plain']);
  assert.deepEqual(hybridRetrieve({documents,scope:'alice',query:'\u0301'}),[]);
});


test('optional semantic threshold filters cosine matches without suppressing keyword matches',()=>{
  const docs=[{id:'strong',scope:'a',text:'unrelated',embeddingModel:'m',embedding:[1,0]},{id:'weak',scope:'a',text:'unrelated',embeddingModel:'m',embedding:[0.5,0.8660254]},{id:'word',scope:'a',text:'garden',embeddingModel:'m',embedding:[0.5,0.8660254]}];
  const base={documents:docs,scope:'a',query:'garden',embedding:[1,0],embeddingModel:'m'};
  assert.deepEqual(hybridRetrieve({...base,minSemanticScore:0.8}).map(item=>item.id).sort(),['strong','word']);
  assert.ok(hybridRetrieve(base).some(item=>item.id==='weak'));
  for(const minSemanticScore of [-0.1,1.1,NaN,'0.5'])assert.throws(()=>hybridRetrieve({...base,minSemanticScore}),/threshold/);
});


test('keyword coverage filters lexical candidates independently of semantic matches',()=>{
  const docs=[{id:'partial',scope:'a',text:'garden',embeddingModel:'m',embedding:[0,1]},{id:'full',scope:'a',text:'garden report',embeddingModel:'m',embedding:[0,1]},{id:'semantic',scope:'a',text:'unrelated',embeddingModel:'m',embedding:[1,0]}];
  const base={documents:docs,scope:'a',query:'garden report',embedding:[1,0],embeddingModel:'m'};
  assert.deepEqual(hybridRetrieve({...base,minKeywordCoverage:0.75}).map(item=>item.id).sort(),['full','semantic']);
  assert.ok(hybridRetrieve(base).some(item=>item.id==='partial'));
  for(const minKeywordCoverage of [-0.1,1.1,NaN,'0.5'])assert.throws(()=>hybridRetrieve({...base,minKeywordCoverage}),/coverage/);
});

test('requiring both signals filters independently qualified matches before applying the limit',()=>{
  const docs=[
    {id:'both',scope:'a',text:'garden report',embeddingModel:'m',embedding:[1,0]},
    {id:'word',scope:'a',text:'garden report',embeddingModel:'m',embedding:[0,1]},
    {id:'meaning',scope:'a',text:'unrelated',embeddingModel:'m',embedding:[1,0]},
    {id:'partial',scope:'a',text:'garden',embeddingModel:'m',embedding:[1,0]},
  ];
  const base={documents:docs,scope:'a',query:'garden report',embedding:[1,0],embeddingModel:'m',includeDetails:true};
  const either=hybridRetrieve(base),both=hybridRetrieve({...base,matchMode:'both',minKeywordCoverage:1,limit:1});
  assert.deepEqual(both.map(item=>item.id),['both']);assert.equal(both[0].keywordCoverage,1);assert.equal(both[0].semanticSimilarity,1);
  assert.ok(either.some(item=>item.id==='word'));assert.ok(either.some(item=>item.id==='meaning'));
  assert.deepEqual(hybridRetrieve({...base,matchMode:'both',minKeywordCoverage:1,minSemanticScore:1}).map(item=>item.id),['both']);
  assert.deepEqual(hybridRetrieve({...base,query:'unmatched',matchMode:'both'}),[]);
  assert.throws(()=>hybridRetrieve({...base,matchMode:'invalid'}),/match mode/);
  assert.throws(()=>hybridRetrieve({documents:docs,scope:'a',query:'garden',matchMode:'both'}),/requires an embedding/);
});

test('retrieval pages preserve ranking and reject invalid offsets',()=>{
  const docs=Array.from({length:53},(_,i)=>({id:`item-${String(i).padStart(2,'0')}`,scope:'alice',text:'garden'}));
  const input={documents:docs,scope:'alice',query:'garden'};
  const all=hybridRetrieve({...input,limit:100});
  const pages=[0,25,50].flatMap(offset=>hybridRetrieve({...input,limit:25,offset}));
  assert.deepEqual(pages,all);assert.equal(pages.length,53);
  assert.deepEqual(hybridRetrieve({...input,offset:53}),[]);
  for(const offset of [-1,5001,1.5,NaN,'1'])assert.throws(()=>hybridRetrieve({...input,offset}),/offset/);
});

test('full semantic rankings remain bounded',()=>{
  const docs=Array.from({length:120},(_,i)=>({id:`item-${i}`,scope:'alice',text:'garden'}));
  assert.equal(hybridRetrieve({documents:docs,scope:'alice',query:'garden',limit:1000}).length,120);
  assert.throws(()=>hybridRetrieve({documents:docs,scope:'alice',query:'garden',limit:1001}),/retrieval/);
});

test('optional phrase matching supports unsegmented and normalized text without changing the default',()=>{
  const docs=[{id:'tokyo',scope:'a',text:'東京都の地図'},{id:'accent',scope:'a',text:'Cafe\u0301 and tea'},{id:'other',scope:'b',text:'東京'}];
  const search=(query,keywordMode='words')=>hybridRetrieve({documents:docs,scope:'a',query,keywordMode,includeDetails:true});
  assert.deepEqual(search('東京'),[]);assert.deepEqual(search('東京','phrase').map(x=>x.id),['tokyo']);
  assert.deepEqual(search('CAFÉ','phrase').map(x=>x.id),['accent']);assert.deepEqual(search('fé and','phrase').map(x=>x.id),['accent']);
  assert.equal(search('東京','phrase')[0].keywordCoverage,1);assert.deepEqual(search('   ','phrase'),[]);
  assert.throws(()=>search('東京','invalid'),/keyword mode/);
});

test('optional mark folding supports accent variants while retaining the default',()=>{
  const docs=[{id:'accent',scope:'a',text:'Café notes'},{id:'plain',scope:'a',text:'cafe notes'}];
  const base={documents:docs,scope:'a',query:'cafe'};
  assert.deepEqual(hybridRetrieve(base).map(item=>item.id),['plain']);
  assert.deepEqual(hybridRetrieve({...base,foldMarks:true}).map(item=>item.id),['accent','plain']);
  assert.deepEqual(hybridRetrieve({...base,query:'FÉ NO',keywordMode:'phrase',foldMarks:true}).map(item=>item.id),['accent','plain']);
  assert.deepEqual(hybridRetrieve({...base,query:'\u0301',keywordMode:'phrase',foldMarks:true}),[]);
  assert.throws(()=>hybridRetrieve({...base,foldMarks:'yes'}),/folding/);
});
