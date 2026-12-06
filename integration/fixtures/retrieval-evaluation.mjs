// Small authored English fixtures, not a representative benchmark.
export const documents=[
  {id:'cat',text:'A kitten sleeps on the sofa.'},
  {id:'garden',text:'Tomatoes grow in the backyard garden.'},
  {id:'space',text:'An astronaut studies distant stars.'},
  {id:'cycle',text:'The bicycle has a flat rear tire.'},
  {id:'bread',text:'Bread dough rises before baking.'},
  {id:'deadline',text:'The project report is due Friday.'}
];
export const queries=[
  {text:'feline resting indoors',relevant:'cat'},
  {text:'cultivating vegetables outdoors',relevant:'garden'},
  {text:'person observing celestial objects',relevant:'space'},
  {text:'punctured wheel on a bike',relevant:'cycle'},
  {text:'yeast mixture for making a loaf',relevant:'bread'},
  {text:'when must the document be submitted',relevant:'deadline'},
  {text:'tomatoes',relevant:'garden'},
  {text:'bicycle',relevant:'cycle'}
];
// No document contains an answer to any of these synthetic queries.
export const noAnswerQueries=[
  'marine biology and coral reefs',
  'learn to play classical piano',
  'the annual financial report earnings',
  'repairing a leaking kitchen faucet'
];

export function scoreRanks(ranks){
  if(!Array.isArray(ranks)||!ranks.length||ranks.some(rank=>!Number.isInteger(rank)||rank<0))throw new Error('Invalid evaluation ranks');
  return {cases:ranks.length,hitAt1:ranks.filter(rank=>rank===1).length/ranks.length,hitAt3:ranks.filter(rank=>rank>0&&rank<=3).length/ranks.length,mrr:ranks.reduce((total,rank)=>total+(rank?1/rank:0),0)/ranks.length};
}
