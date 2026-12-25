// Pure ranking only: callers own authorization, embedding generation and storage.
// Rankings are fused by rank, not raw score, because score scales differ.
const MAX_DOCUMENTS=5000,MAX_DIMENSIONS=4096,MAX_TEXT=16000,MAX_QUERY=1000;
function vector(value,dimension){
  if(!Array.isArray(value)||!value.length||value.length>MAX_DIMENSIONS||(dimension&&value.length!==dimension))return null;
  let norm=0;
  for(const n of value){if(typeof n!=='number'||!Number.isFinite(n)||Math.abs(n)>1e6)return null;norm+=n*n;}
  return norm>0&&Number.isFinite(norm)?Math.sqrt(norm):null;
}
function normalize(text,foldMarks){const lower=text.toLowerCase();return foldMarks?lower.normalize('NFD').replace(/\p{M}+/gu,'').normalize('NFC'):lower.normalize('NFC');}
function tokens(text,foldMarks){return [...new Set(normalize(text,foldMarks).match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)||[])];}

/** Rank a single authorized scope; embeddings from different models never mix. */
export function hybridRetrieve({documents,scope,query,embedding,embeddingModel,limit=10,offset=0,minSemanticScore=0,minKeywordCoverage=0,keywordMode='words',foldMarks=false,matchMode='either',includeDetails=false,signal}={}){
  if(!Array.isArray(documents)||documents.length>MAX_DOCUMENTS||typeof scope!=='string'||!scope||scope.length>256||typeof query!=='string'||query.length>MAX_QUERY||!Number.isInteger(limit)||limit<1||limit>1000)throw new Error('Invalid retrieval request');
  if(!Number.isInteger(offset)||offset<0||offset>MAX_DOCUMENTS)throw new Error('Invalid retrieval offset');
  if(typeof includeDetails!=='boolean')throw new Error('Invalid retrieval detail option');
  if(typeof minSemanticScore!=='number'||!Number.isFinite(minSemanticScore)||minSemanticScore<0||minSemanticScore>1)throw new Error('Invalid semantic threshold');
  if(typeof minKeywordCoverage!=='number'||!Number.isFinite(minKeywordCoverage)||minKeywordCoverage<0||minKeywordCoverage>1)throw new Error('Invalid keyword coverage');
  if(!['words','phrase'].includes(keywordMode))throw new Error('Invalid keyword mode');
  if(typeof foldMarks!=='boolean')throw new Error('Invalid mark folding option');
  if(!['either','both'].includes(matchMode))throw new Error('Invalid match mode');
  if(signal!==undefined&&!(signal instanceof AbortSignal))throw new Error('Invalid cancellation signal');
  if(signal?.aborted)throw new Error('Retrieval cancelled');
  const terms=tokens(query,foldMarks),phrase=normalize(query.trim(),foldMarks),hasEmbedding=embedding!==undefined;
  const queryNorm=hasEmbedding?vector(embedding):null;
  if(matchMode==='both'&&!hasEmbedding)throw new Error('Both match mode requires an embedding');
  if(hasEmbedding&&(!queryNorm||typeof embeddingModel!=='string'||!embeddingModel||embeddingModel.length>256))throw new Error('Invalid query embedding');
  if(!(keywordMode==='phrase'?phrase:terms.length)&&!hasEmbedding)return [];
  const keyword=[],semantic=[],seen=new Set();
  for(const doc of documents){
    if(signal?.aborted)throw new Error('Retrieval cancelled');
    if(!doc||doc.scope!==scope)continue;
    if(typeof doc.id!=='string'||!doc.id||doc.id.length>256||seen.has(doc.id)||typeof doc.text!=='string'||doc.text.length>MAX_TEXT)throw new Error('Invalid retrieval document');
    seen.add(doc.id);
    const lexical=keywordMode==='phrase'?(phrase&&normalize(doc.text,foldMarks).includes(phrase)?1:0):(()=>{const words=new Set(tokens(doc.text,foldMarks));return terms.length?terms.filter(term=>words.has(term)).length/terms.length:0;})();
    if(lexical&&lexical>=minKeywordCoverage)keyword.push({id:doc.id,score:lexical});
    if(hasEmbedding&&doc.embeddingModel===embeddingModel&&doc.embedding!==undefined){
      const norm=vector(doc.embedding,embedding.length);
      if(!norm)throw new Error('Invalid document embedding');
      let dot=0;for(let i=0;i<embedding.length;i++)dot+=embedding[i]*doc.embedding[i];
      const score=dot/(queryNorm*norm);
      if(score>0&&score>=minSemanticScore)semantic.push({id:doc.id,score});
    }
  }
  const order=(a,b)=>b.score-a.score||(a.id<b.id?-1:a.id>b.id?1:0);
  keyword.sort(order);semantic.sort(order);
  const fused=new Map();
  for(const list of [keyword,semantic])list.forEach((item,index)=>fused.set(item.id,(fused.get(item.id)||0)+1/(60+index+1)));
  if(matchMode==='both'){const keywordIds=new Set(keyword.map(item=>item.id)),semanticIds=new Set(semantic.map(item=>item.id));for(const id of fused.keys())if(!semanticIds.has(id)||!keywordIds.has(id))fused.delete(id);}
  const ranked=[...fused].map(([id,score])=>({id,score})).sort(order).slice(offset,offset+limit);
  if(!includeDetails)return ranked;
  const keywordScores=new Map(keyword.map(item=>[item.id,item.score])),semanticScores=new Map(semantic.map(item=>[item.id,item.score]));
  return ranked.map(item=>({...item,keywordCoverage:keywordScores.get(item.id)??null,semanticSimilarity:semanticScores.get(item.id)??null}));
}
