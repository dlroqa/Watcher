import test from 'node:test';
import assert from 'node:assert/strict';
import {hybridRetrieve} from '../packages/core/hybrid-retrieval.mjs';
import {markDocuments,markQueries,markNoAnswerQueries} from '../integration/fixtures/retrieval-marks.mjs';

test('synthetic mark-folding diagnostic exposes both matches and collisions',()=>{
  const documents=markDocuments.map(item=>({...item,scope:'fixture'})),ids=new Set(documents.map(item=>item.id));
  assert.equal(ids.size,documents.length);for(const query of markQueries)assert.ok(ids.has(query.relevant));
  const evaluate=foldMarks=>{
    const search=query=>hybridRetrieve({documents,scope:'fixture',query,foldMarks});
    return {labeledTop1:markQueries.filter(query=>search(query.text)[0]?.id===query.relevant).length,noAnswerWithResults:markNoAnswerQueries.filter(query=>search(query).length>0).length};
  };
  const exact=evaluate(false),folded=evaluate(true);
  assert.deepEqual(exact,{labeledTop1:0,noAnswerWithResults:0});assert.deepEqual(folded,{labeledTop1:4,noAnswerWithResults:3});
  console.log('Synthetic mark-folding diagnostic:',JSON.stringify({labeledCases:markQueries.length,noAnswerCases:markNoAnswerQueries.length,exact,folded}));
});
