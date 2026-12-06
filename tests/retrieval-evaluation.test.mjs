import test from 'node:test';
import assert from 'node:assert/strict';
import {documents,queries,noAnswerQueries,scoreRanks,thresholdTradeoff} from '../integration/fixtures/retrieval-evaluation.mjs';

test('evaluation cases reference unique documents and score missing results correctly',()=>{
  const ids=new Set(documents.map(item=>item.id));assert.equal(ids.size,documents.length);
  assert.ok(queries.every(item=>ids.has(item.relevant)&&item.text));
  assert.ok(noAnswerQueries.length>0&&noAnswerQueries.every(text=>typeof text==='string'&&text.length>0));
  assert.deepEqual(scoreRanks([1,2,0,4]),{cases:4,hitAt1:0.25,hitAt3:0.5,mrr:0.4375});
  assert.throws(()=>scoreRanks([]),/Invalid/);
});

test('threshold diagnostic counts correct top matches and no-answer suggestions',()=>{
  const positive=[{score:0.8,correct:true},{score:0.7,correct:false},{score:0.4,correct:true}],negative=[0.6,0.2];
  assert.deepEqual(thresholdTradeoff(positive,negative,[0.5,0.75]),[
    {threshold:0.5,correctTop1:1,answerable:3,noAnswerWithResult:1,noAnswer:2},
    {threshold:0.75,correctTop1:1,answerable:3,noAnswerWithResult:0,noAnswer:2}
  ]);
  assert.throws(()=>thresholdTradeoff(positive,negative,[NaN]),/Invalid/);
});
