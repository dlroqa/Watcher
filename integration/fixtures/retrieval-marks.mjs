// Synthetic literal examples; labels express the intended meaning of each query.
export const markDocuments=[
  {id:'coffee',text:'café'},
  {id:'meeting',text:'reunión'},
  {id:'party',text:'piñata'},
  {id:'action',text:'ação'},
  {id:'year',text:'año'},
  {id:'more',text:'más'},
  {id:'cv',text:'résumé'}
];
export const markQueries=[
  {text:'cafe',relevant:'coffee'},
  {text:'reunion',relevant:'meeting'},
  {text:'pinata',relevant:'party'},
  {text:'acao',relevant:'action'}
];
// Intended meanings are the Portuguese anatomy term, Spanish conjunction,
// and the English verb, not the differently marked documents above.
export const markNoAnswerQueries=['ano','mas','resume'];
