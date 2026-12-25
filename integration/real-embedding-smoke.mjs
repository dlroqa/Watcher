// Synthetic, credential-free smoke test against an operator-bound local engine.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';
import {createLocalEngineProxy} from '../server/local-engine-proxy.mjs';
import {buildSemanticIndex} from '../packages/core/semantic-index.mjs';
import {hybridRetrieve} from '../packages/core/hybrid-retrieval.mjs';
import {documents,queries,noAnswerQueries,scoreRanks,thresholdTradeoff} from './fixtures/retrieval-evaluation.mjs';
import {heldoutDocuments,heldoutQueries,heldoutNoAnswerQueries} from './fixtures/retrieval-heldout.mjs';
import {conflictingDocuments,conflictingQueries,conflictingNoAnswerQueries} from './fixtures/retrieval-conflicting.mjs';
import {multilingualDocuments,multilingualQueries,multilingualNoAnswerQueries} from './fixtures/retrieval-multilingual.mjs';
import {negationDocuments,negationQueries,negationNoAnswerQueries} from './fixtures/retrieval-negation.mjs';

const directory=mkdtempSync(join(tmpdir(),'watcher-real-embedding-')),socketPath=join(directory,'engine.sock');
const proxy=createLocalEngineProxy({socketPath,port:Number(process.env.ENGINE_PORT),enableEmbeddings:true});let app;
try{
  await proxy.listen();const db=openDatabase(':memory:');app=buildApp(db,{localInferenceSocket:socketPath,enableLocalEmbeddings:true});
  const admin=await createUser(db,'fixture-admin','synthetic-password-long','admin');
  const headers={cookie:`watcher_session=${issueSession(db,admin.id)}`,'x-watcher-request':'1'};
  assert.equal((await app.inject({method:'PUT',url:`/api/admin/users/${admin.id}/quota`,headers,payload:{dailyRequestLimit:200}})).statusCode,200);
  const created=await app.inject({method:'POST',url:'/api/admin/providers',headers,payload:{type:'local-socket',name:'Fixture'}});assert.equal(created.statusCode,201);
  const id=created.json().provider.id;
  assert.equal((await app.inject({method:'PATCH',url:`/api/admin/providers/${id}`,headers,payload:{enabled:true}})).statusCode,200);
  const registered=await app.inject({method:'POST',url:`/api/admin/providers/${id}/models`,headers,payload:{model:'watcher-embedding-fixture'}});assert.equal(registered.statusCode,201);
  const model=registered.json().model.id;
  assert.equal((await app.inject({method:'PUT',url:`/api/admin/providers/${id}/models/${model}/capabilities`,headers,payload:{declared:['embeddings']}})).statusCode,200);
  const listing=await app.inject({method:'GET',url:'/api/memory/embedding-models',headers});assert.equal(listing.statusCode,200);
  const epoch=listing.json().models.find(entry=>entry.id===model)?.epoch;assert.ok(Number.isSafeInteger(epoch));
  const request=(text,expectedEpoch=epoch)=>app.inject({method:'POST',url:'/api/memory/embeddings',headers,payload:{model,text,confirm:true,expectedEpoch}});
  assert.equal((await request('synthetic stale request',epoch+1)).statusCode,409);
  assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(admin.id),undefined);
  const first=await request('search_document: A synthetic garden note about tomatoes.');assert.equal(first.statusCode,200,first.body);
  const second=await request('search_query: Where do tomatoes grow?');assert.equal(second.statusCode,200,second.body);
  assert.equal(first.json().epoch,epoch);assert.equal(second.json().epoch,epoch);
  const a=first.json().embedding,b=second.json().embedding;
  assert.equal(a.length,768);assert.equal(b.length,768);assert.ok(a.every(Number.isFinite)&&b.every(Number.isFinite));assert.notDeepEqual(a,b);
  const vectors=new Map(),adapter={model:'fixture-nomic-v1',dimensions:768,embed:async(text,{purpose})=>{const result=await request(`${purpose==='document'?'search_document: ':'search_query: '}${text}`);assert.equal(result.statusCode,200,result.body);const embedding=result.json().embedding;vectors.set(`${purpose}:${text}`,embedding);return embedding;}};
  const index=await buildSemanticIndex({scope:admin.id,adapter,documents:[
    {id:'cat',text:'A kitten sleeps on the sofa.'},
    {id:'garden',text:'Tomatoes grow in the backyard garden.'},
    {id:'space',text:'An astronaut studies distant stars.'}
  ]});
  try{
    assert.equal((await index.search('feline resting indoors'))[0]?.id,'cat');
    assert.equal((await index.search('cultivating vegetables outdoors'))[0]?.id,'garden');
  }finally{index.dispose();}
  const evaluation=await buildSemanticIndex({scope:admin.id,adapter,documents}),hybridRanks=[],keywordRanks=[];let hybridNoAnswer=0,keywordNoAnswer=0;
  try{
    for(const query of queries){
      const hybrid=await evaluation.search(query.text),keyword=hybridRetrieve({scope:admin.id,documents:documents.map(doc=>({...doc,scope:admin.id})),query:query.text});
      hybridRanks.push(hybrid.findIndex(result=>result.id===query.relevant)+1);
      keywordRanks.push(keyword.findIndex(result=>result.id===query.relevant)+1);
    }
    for(const query of noAnswerQueries){
      if((await evaluation.search(query)).length)hybridNoAnswer++;
      if(hybridRetrieve({scope:admin.id,documents:documents.map(doc=>({...doc,scope:admin.id})),query}).length)keywordNoAnswer++;
    }
  }finally{evaluation.dispose();}
  console.log('Synthetic retrieval metrics:',JSON.stringify({hybrid:scoreRanks(hybridRanks),keyword:scoreRanks(keywordRanks),noAnswer:{cases:noAnswerQueries.length,hybridWithResults:hybridNoAnswer,keywordWithResults:keywordNoAnswer}}));
  function cosine(x,y){let dot=0,nx=0,ny=0;for(let i=0;i<x.length;i++){dot+=x[i]*y[i];nx+=x[i]*x[i];ny+=y[i]*y[i];}return dot/Math.sqrt(nx*ny);}
  function top(text){const query=vectors.get(`query:${text}`);return documents.map(doc=>({id:doc.id,score:cosine(query,vectors.get(`document:${doc.text}`))})).sort((x,y)=>y.score-x.score)[0];}
  const positive=queries.map(query=>{const best=top(query.text);return {score:best.score,correct:best.id===query.relevant};}),negative=noAnswerQueries.map(query=>top(query).score);
  console.log('Synthetic semantic-only cutoff diagnostic:',JSON.stringify(thresholdTradeoff(positive,negative,[0.3,0.4,0.5,0.6,0.7,0.8])));
  const heldout=await buildSemanticIndex({scope:admin.id,adapter,documents:heldoutDocuments}),heldoutHybrid=[],heldoutKeyword=[];let heldoutHybridNoAnswer=0,heldoutKeywordNoAnswer=0;
  const heldoutPlain=heldoutDocuments.map(doc=>({...doc,scope:admin.id}));
  try{
    for(const query of heldoutQueries){
      const ranked=await heldout.search(query.text),keyword=hybridRetrieve({scope:admin.id,documents:heldoutPlain,query:query.text});
      heldoutHybrid.push(ranked.findIndex(result=>result.id===query.relevant)+1);heldoutKeyword.push(keyword.findIndex(result=>result.id===query.relevant)+1);
    }
    for(const query of heldoutNoAnswerQueries){
      if((await heldout.search(query)).length)heldoutHybridNoAnswer++;
      if(hybridRetrieve({scope:admin.id,documents:heldoutPlain,query}).length)heldoutKeywordNoAnswer++;
    }
  }finally{heldout.dispose();}
  const heldoutVectors=heldoutDocuments.map(doc=>({...doc,scope:admin.id,embeddingModel:adapter.model,embedding:vectors.get(`document:${doc.text}`)}));
  function heldoutRank(text,minSemanticScore,minKeywordCoverage=0,matchMode='either'){return hybridRetrieve({scope:admin.id,documents:heldoutVectors,query:text,embedding:vectors.get(`query:${text}`),embeddingModel:adapter.model,minSemanticScore,minKeywordCoverage,matchMode});}
  const heldoutCutoffs=[0.5,0.6,0.7].map(threshold=>({threshold,correctTop1:heldoutQueries.filter(query=>heldoutRank(query.text,threshold)[0]?.id===query.relevant).length,answerable:heldoutQueries.length,noAnswerWithResult:heldoutNoAnswerQueries.filter(query=>heldoutRank(query,threshold).length>0).length,noAnswer:heldoutNoAnswerQueries.length}));
  const heldoutCoverage=[0,0.5,0.75,1].map(coverage=>({minSemanticScore:0.6,minKeywordCoverage:coverage,correctTop1:heldoutQueries.filter(query=>heldoutRank(query.text,0.6,coverage)[0]?.id===query.relevant).length,answerable:heldoutQueries.length,noAnswerWithResult:heldoutNoAnswerQueries.filter(query=>heldoutRank(query,0.6,coverage).length>0).length,noAnswer:heldoutNoAnswerQueries.length}));
  const matchModes=[{minSemanticScore:0,minKeywordCoverage:0},{minSemanticScore:0.6,minKeywordCoverage:0.5}].flatMap(({minSemanticScore,minKeywordCoverage})=>['either','both'].map(matchMode=>{
    const rank=text=>heldoutRank(text,minSemanticScore,minKeywordCoverage,matchMode);
    const answerRanks=heldoutQueries.map(query=>rank(query.text).findIndex(result=>result.id===query.relevant)+1);
    return {matchMode,minSemanticScore,minKeywordCoverage,answerable:scoreRanks(answerRanks),answerableWithNoResult:heldoutQueries.filter(query=>rank(query.text).length===0).length,noAnswerWithResult:heldoutNoAnswerQueries.filter(query=>rank(query).length>0).length,noAnswerCases:heldoutNoAnswerQueries.length};
  }));
  console.log('Held-out synthetic retrieval metrics:',JSON.stringify({hybrid:scoreRanks(heldoutHybrid),keyword:scoreRanks(heldoutKeyword),noAnswer:{cases:heldoutNoAnswerQueries.length,hybridWithResults:heldoutHybridNoAnswer,keywordWithResults:heldoutKeywordNoAnswer},hybridCutoffs:heldoutCutoffs,hybridCoverage:heldoutCoverage,matchModes}));
  const conflictIndex=await buildSemanticIndex({scope:admin.id,adapter,documents:conflictingDocuments}),conflictHybrid=[],conflictKeyword=[];let conflictHybridNoAnswer=0,conflictKeywordNoAnswer=0;
  const conflictPlain=conflictingDocuments.map(doc=>({...doc,scope:admin.id}));
  try{
    for(const query of conflictingQueries){
      const hybrid=await conflictIndex.search(query.text),keyword=hybridRetrieve({scope:admin.id,documents:conflictPlain,query:query.text});
      conflictHybrid.push(hybrid.findIndex(result=>result.id===query.relevant)+1);conflictKeyword.push(keyword.findIndex(result=>result.id===query.relevant)+1);
    }
    for(const query of conflictingNoAnswerQueries){
      if((await conflictIndex.search(query)).length)conflictHybridNoAnswer++;
      if(hybridRetrieve({scope:admin.id,documents:conflictPlain,query}).length)conflictKeywordNoAnswer++;
    }
  }finally{conflictIndex.dispose();}
  console.log('Conflicting synthetic retrieval metrics:',JSON.stringify({hybrid:scoreRanks(conflictHybrid),keyword:scoreRanks(conflictKeyword),noAnswer:{cases:conflictingNoAnswerQueries.length,hybridWithResults:conflictHybridNoAnswer,keywordWithResults:conflictKeywordNoAnswer}}));
  const multilingualIndex=await buildSemanticIndex({scope:admin.id,adapter,documents:multilingualDocuments});
  try{for(const query of multilingualQueries)await multilingualIndex.search(query.text);for(const query of multilingualNoAnswerQueries)await multilingualIndex.search(query);}finally{multilingualIndex.dispose();}
  const multilingualPlain=multilingualDocuments.map(doc=>({...doc,scope:admin.id})),multilingualVectors=multilingualPlain.map(doc=>({...doc,embeddingModel:adapter.model,embedding:vectors.get(`document:${doc.text}`)}));
  const multilingualMetrics=['words','phrase'].map(keywordMode=>{
    const keyword=text=>hybridRetrieve({scope:admin.id,documents:multilingualPlain,query:text,keywordMode});
    const hybrid=text=>hybridRetrieve({scope:admin.id,documents:multilingualVectors,query:text,embedding:vectors.get(`query:${text}`),embeddingModel:adapter.model,keywordMode});
    const ranks=rank=>multilingualQueries.map(query=>rank(query.text).findIndex(item=>item.id===query.relevant)+1);
    return {keywordMode,keyword:scoreRanks(ranks(keyword)),hybrid:scoreRanks(ranks(hybrid)),noAnswer:{cases:multilingualNoAnswerQueries.length,keywordWithResults:multilingualNoAnswerQueries.filter(query=>keyword(query).length>0).length,hybridWithResults:multilingualNoAnswerQueries.filter(query=>hybrid(query).length>0).length}};
  });
  console.log('Multilingual synthetic retrieval metrics:',JSON.stringify(multilingualMetrics));
  const negationIndex=await buildSemanticIndex({scope:admin.id,adapter,documents:negationDocuments});
  try{for(const query of negationQueries)await negationIndex.search(query.text);for(const query of negationNoAnswerQueries)await negationIndex.search(query);}finally{negationIndex.dispose();}
  const negationPlain=negationDocuments.map(doc=>({...doc,scope:admin.id})),negationVectors=negationPlain.map(doc=>({...doc,embeddingModel:adapter.model,embedding:vectors.get(`document:${doc.text}`)}));
  const negationMetrics=['keyword','hybrid'].map(mode=>{
    const rank=text=>hybridRetrieve({scope:admin.id,documents:mode==='keyword'?negationPlain:negationVectors,query:text,...(mode==='hybrid'?{embedding:vectors.get(`query:${text}`),embeddingModel:adapter.model}:{})});
    return {mode,answerable:scoreRanks(negationQueries.map(query=>rank(query.text).findIndex(item=>item.id===query.relevant)+1)),oppositeTop1:negationQueries.filter(query=>rank(query.text)[0]?.id===query.opposite).length,noAnswerWithResults:negationNoAnswerQueries.filter(query=>rank(query).length>0).length,noAnswerCases:negationNoAnswerQueries.length};
  });
  console.log('Synthetic negation contrast retrieval metrics:',JSON.stringify(negationMetrics));
  assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get(admin.id).requests,7+documents.length+queries.length+noAnswerQueries.length+heldoutDocuments.length+heldoutQueries.length+heldoutNoAnswerQueries.length+conflictingDocuments.length+conflictingQueries.length+conflictingNoAnswerQueries.length+multilingualDocuments.length+multilingualQueries.length+multilingualNoAnswerQueries.length+negationDocuments.length+negationQueries.length+negationNoAnswerQueries.length);
  assert.equal(db.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,0);
  console.log('Real local embedding transport and synthetic hybrid retrieval smoke checks passed.');
}finally{if(app)await app.close();proxy.server.closeAllConnections();await new Promise(resolve=>proxy.server.close(resolve));rmSync(directory,{recursive:true,force:true});}
