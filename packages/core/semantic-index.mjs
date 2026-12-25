import {hybridRetrieve} from './hybrid-retrieval.mjs';

// This component trusts its caller to supply a local adapter and authorized
// records. It cannot prevent an adapter from transmitting the text it receives.
const MAX_DOCUMENTS=1000,MAX_TEXT=16000,MAX_QUERY=1000,MAX_DIMENSIONS=4096;
function checkSignal(signal){if(signal!==undefined&&!(signal instanceof AbortSignal))throw new Error('Invalid cancellation signal');if(signal?.aborted)throw new Error('Semantic indexing cancelled');}
function checkVector(vector,dimension){
  if(!Array.isArray(vector)||vector.length!==dimension)throw new Error('Invalid embedding');
  let norm=0;for(const n of vector){if(typeof n!=='number'||!Number.isFinite(n)||Math.abs(n)>1e6)throw new Error('Invalid embedding');norm+=n*n;}
  if(!norm||!Number.isFinite(norm))throw new Error('Invalid embedding');return [...vector];
}

// The model identifier must change whenever the embedding space changes.
export async function buildSemanticIndex({scope,documents,adapter,signal}={}){
  checkSignal(signal);
  if(typeof scope!=='string'||!scope||scope.length>256||!Array.isArray(documents)||documents.length>MAX_DOCUMENTS||!adapter||typeof adapter.model!=='string'||!adapter.model||adapter.model.length>256||!Number.isInteger(adapter.dimensions)||adapter.dimensions<1||adapter.dimensions>MAX_DIMENSIONS||typeof adapter.embed!=='function')throw new Error('Invalid semantic index configuration');
  const model=adapter.model,dimensions=adapter.dimensions,embed=adapter.embed.bind(adapter),ids=new Set(),snapshot=[];
  for(const doc of documents){if(!doc||typeof doc.id!=='string'||!doc.id||doc.id.length>256||ids.has(doc.id)||typeof doc.text!=='string'||!doc.text||doc.text.length>MAX_TEXT)throw new Error('Invalid semantic document');ids.add(doc.id);snapshot.push({id:doc.id,text:doc.text});}
  checkSignal(signal);const indexed=[];
  for(const doc of snapshot){checkSignal(signal);const result=await embed(doc.text,{purpose:'document',signal});checkSignal(signal);const embedding=checkVector(result,dimensions);checkSignal(signal);indexed.push({...doc,scope,embeddingModel:model,embedding});}
  let disposed=false,busy=false,activeSearch=null,lastSearch=null;
  return {
    get size(){return indexed.length;},
    dispose(){disposed=true;activeSearch?.abort();indexed.length=0;lastSearch=null;},
    clearSearch(){lastSearch=null;activeSearch?.abort();},
    // Reuse the last validated query vector without sending another request.
    rerank(ids){
      if(disposed)throw new Error('Semantic index disposed');
      if(!lastSearch)throw new Error('No semantic search available');
      if(!Array.isArray(ids)||ids.length>MAX_DOCUMENTS||ids.some(id=>typeof id!=='string'||!id||id.length>256)||new Set(ids).size!==ids.length)throw new Error('Invalid retrieval selection');
      const allowed=new Set(ids),documents=indexed.filter(item=>allowed.has(item.id));
      return hybridRetrieve({...lastSearch,documents});
    },
    async search(query,{limit=10,minSemanticScore=0,minKeywordCoverage=0,keywordMode='words',foldMarks=false,matchMode='either',includeDetails=false,signal:searchSignal}={}){
      checkSignal(searchSignal);if(disposed)throw new Error('Semantic index disposed');
      if(typeof query!=='string'||!query.trim()||query.length>MAX_QUERY)throw new Error('Invalid semantic query');
      if(!Number.isInteger(limit)||limit<1||limit>MAX_DOCUMENTS)throw new Error('Invalid retrieval limit');
      if(typeof includeDetails!=='boolean')throw new Error('Invalid retrieval detail option');
      if(typeof minSemanticScore!=='number'||!Number.isFinite(minSemanticScore)||minSemanticScore<0||minSemanticScore>1)throw new Error('Invalid semantic threshold');
      if(typeof minKeywordCoverage!=='number'||!Number.isFinite(minKeywordCoverage)||minKeywordCoverage<0||minKeywordCoverage>1)throw new Error('Invalid keyword coverage');
      if(!['words','phrase'].includes(keywordMode))throw new Error('Invalid keyword mode');
      if(typeof foldMarks!=='boolean')throw new Error('Invalid mark folding option');
      if(!['either','both'].includes(matchMode))throw new Error('Invalid match mode');
      if(busy)throw new Error('Semantic search already running');
      if(!indexed.length){lastSearch=null;return [];}
      lastSearch=null;busy=true;
      const controller=new AbortController(),cancel=()=>controller.abort();activeSearch=controller;
      searchSignal?.addEventListener('abort',cancel,{once:true});
      try{
        const result=await embed(query,{purpose:'query',signal:controller.signal});
        if(disposed)throw new Error('Semantic index disposed');checkSignal(controller.signal);
        const embedding=checkVector(result,dimensions);
        if(disposed)throw new Error('Semantic index disposed');checkSignal(controller.signal);
        const options={scope,query,embedding,embeddingModel:model,limit,minSemanticScore,minKeywordCoverage,keywordMode,foldMarks,matchMode,includeDetails};const ranked=hybridRetrieve({...options,documents:indexed,signal:controller.signal});lastSearch=options;return ranked;
      }finally{searchSignal?.removeEventListener('abort',cancel);activeSearch=null;busy=false;}
    }
  };
}
