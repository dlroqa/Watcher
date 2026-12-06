import test from 'node:test';
import assert from 'node:assert/strict';
import {documents,queries,noAnswerQueries,scoreRanks} from '../integration/fixtures/retrieval-evaluation.mjs';

test('evaluation cases reference unique documents and score missing results correctly',()=>{
  const ids=new Set(documents.map(item=>item.id));assert.equal(ids.size,documents.length);
  assert.ok(queries.every(item=>ids.has(item.relevant)&&item.text));
  assert.ok(noAnswerQueries.length>0&&noAnswerQueries.every(text=>typeof text==='string'&&text.length>0));
  assert.deepEqual(scoreRanks([1,2,0,4]),{cases:4,hitAt1:0.25,hitAt3:0.5,mrr:0.4375});
  assert.throws(()=>scoreRanks([]),/Invalid/);
});
