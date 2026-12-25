// Authored contrast pairs for diagnostics, not statements about real policies.
// Each question has one labeled source and a near-identical opposite-polarity distractor.
export const negationDocuments=[
  {id:'garden-allowed',text:'The garden archive allows photography during Saturday tours.'},
  {id:'gallery-denied',text:'The gallery archive prohibits photography during Saturday tours.'},
  {id:'ferry-allowed',text:'The island ferry allows bicycles on morning crossings.'},
  {id:'harbor-denied',text:'The harbor ferry prohibits bicycles on morning crossings.'},
  {id:'cedar-allowed',text:'The Cedar workshop permits outside food during training.'},
  {id:'maple-denied',text:'The Maple workshop forbids outside food during training.'},
  {id:'north-allowed',text:'The North laboratory allows visitors to enter without a badge.'},
  {id:'south-denied',text:'The South laboratory does not allow visitors to enter without a badge.'}
];
export const negationQueries=[
  {text:'Which archive allows photography during Saturday tours?',relevant:'garden-allowed',opposite:'gallery-denied'},
  {text:'Which archive prohibits photography during Saturday tours?',relevant:'gallery-denied',opposite:'garden-allowed'},
  {text:'Which ferry allows bicycles on morning crossings?',relevant:'ferry-allowed',opposite:'harbor-denied'},
  {text:'Which ferry prohibits bicycles on morning crossings?',relevant:'harbor-denied',opposite:'ferry-allowed'},
  {text:'Which workshop permits outside food during training?',relevant:'cedar-allowed',opposite:'maple-denied'},
  {text:'Which workshop forbids outside food during training?',relevant:'maple-denied',opposite:'cedar-allowed'},
  {text:'Which laboratory allows visitors to enter without a badge?',relevant:'north-allowed',opposite:'south-denied'},
  {text:'Which laboratory does not allow visitors to enter without a badge?',relevant:'south-denied',opposite:'north-allowed'}
];
// These ask for details absent from both members of each pair.
export const negationNoAnswerQueries=[
  'What time do Saturday archive tours begin?',
  'How much does the morning ferry crossing cost?',
  'Who leads workshop training?',
  'How long does a laboratory visitor badge last?'
];
