import test from 'node:test';
import assert from 'node:assert/strict';
import {negationDocuments,negationQueries,negationNoAnswerQueries} from '../integration/fixtures/retrieval-negation.mjs';
import {hybridRetrieve} from '../packages/core/hybrid-retrieval.mjs';

test('negation diagnostic has unique labeled contrasts and absent-detail queries',()=>{
  const byId=new Map(negationDocuments.map(doc=>[doc.id,doc]));
  assert.equal(byId.size,negationDocuments.length);assert.equal(negationQueries.length,8);assert.equal(negationNoAnswerQueries.length,4);
  for(const query of negationQueries){
    assert.ok(query.text&&byId.has(query.relevant)&&byId.has(query.opposite));assert.notEqual(query.relevant,query.opposite);
    const inverse=negationQueries.find(other=>other.relevant===query.opposite&&other.opposite===query.relevant);assert.ok(inverse);
  }
  assert.equal(new Set([...negationQueries.map(query=>query.text),...negationNoAnswerQueries]).size,12);
  const docs=negationDocuments.map(doc=>({...doc,scope:'fixture'}));
  for(const query of negationQueries){const results=hybridRetrieve({documents:docs,scope:'fixture',query:query.text});assert.ok(results.some(result=>result.id===query.relevant));assert.ok(results.some(result=>result.id===query.opposite));}
});
