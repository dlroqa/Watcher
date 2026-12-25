import test from 'node:test';
import assert from 'node:assert/strict';
import {hybridRetrieve} from '../packages/core/hybrid-retrieval.mjs';
import {multilingualDocuments,multilingualQueries,multilingualNoAnswerQueries} from '../integration/fixtures/retrieval-multilingual.mjs';

test('multilingual diagnostic retains labeled examples and substring collision cases',()=>{
  const ids=new Set(multilingualDocuments.map(item=>item.id));assert.equal(ids.size,multilingualDocuments.length);
  const documents=multilingualDocuments.map(item=>({...item,scope:'fixture'}));
  for(const query of multilingualQueries){assert.ok(ids.has(query.relevant));assert.ok(hybridRetrieve({documents,scope:'fixture',query:query.text,keywordMode:'phrase'}).some(item=>item.id===query.relevant));}
  for(const query of multilingualNoAnswerQueries.slice(0,2)){
    assert.equal(hybridRetrieve({documents,scope:'fixture',query,keywordMode:'words'}).length,0);
    assert.ok(hybridRetrieve({documents,scope:'fixture',query,keywordMode:'phrase'}).length>0);
  }
});
