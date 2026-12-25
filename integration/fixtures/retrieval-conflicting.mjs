// Synthetic paired notes test retrieval when similar facts differ by time or subject.
// Labels identify the note containing the requested fact; they do not establish truth.
export const conflictingDocuments=[
  {id:'route-old',text:'In January, the shuttle to the museum departed from the south gate.'},
  {id:'route-new',text:'In March, the shuttle to the museum departed from the east gate.'},
  {id:'schedule-old',text:'The April design meeting was scheduled for Monday at nine.'},
  {id:'schedule-new',text:'The May design meeting was scheduled for Monday at eleven.'},
  {id:'pet-one',text:'Mira’s dog Nori prefers the blue ball.'},
  {id:'pet-two',text:'Lee’s dog Nori prefers the yellow ball.'},
  {id:'project-one',text:'The Atlas project budget review is due on Tuesday.'},
  {id:'project-two',text:'The Orion project budget review is due on Thursday.'}
];
export const conflictingQueries=[
  {text:'Where did the museum shuttle leave in January?',relevant:'route-old'},
  {text:'Where did the museum shuttle leave in March?',relevant:'route-new'},
  {text:'What time was the April design meeting?',relevant:'schedule-old'},
  {text:'What time was the May design meeting?',relevant:'schedule-new'},
  {text:'What color ball does Mira’s dog Nori like?',relevant:'pet-one'},
  {text:'What color ball does Lee’s dog Nori like?',relevant:'pet-two'},
  {text:'When is the Atlas budget review due?',relevant:'project-one'},
  {text:'When is the Orion budget review due?',relevant:'project-two'}
];
export const conflictingNoAnswerQueries=[
  'What was the museum shuttle fare in March?',
  'Where was the April design meeting held?',
  'What breed is Mira’s dog Nori?',
  'Who approved the Orion project budget?'
];
