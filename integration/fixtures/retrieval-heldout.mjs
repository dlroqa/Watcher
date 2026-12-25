// Separately authored synthetic cases for diagnostics, not representative user data.
// These documents and queries are distinct from retrieval-evaluation.mjs.
export const heldoutDocuments=[
  {id:'tea',text:'The preferred afternoon drink is mint tea.'},
  {id:'bus',text:'The museum bus leaves from the north entrance.'},
  {id:'jacket',text:'The blue rain jacket is stored in the hallway closet.'},
  {id:'meet',text:'The design meeting starts at ten on Tuesday.'},
  {id:'meal',text:'Dinner will be lentil soup with carrots.'},
  {id:'plant',text:'The fern is watered every Sunday morning.'},
  {id:'book',text:'The astronomy book was borrowed from the public library.'},
  {id:'bike',text:'The bicycle helmet is bright orange.'},
  {id:'music',text:'The concert tickets are for the balcony section.'},
  {id:'hike',text:'The planned walking route follows the river trail.'},
  {id:'pet',text:'The dog prefers the green rubber ball.'},
  {id:'camera',text:'The camera battery is charging beside the desk.'},
  {id:'language',text:'Spanish class meets online on Thursday evenings.'},
  {id:'repair',text:'The lamp needs a replacement light bulb.'},
  {id:'travel',text:'The train to the coast departs at noon.'},
  {id:'work',text:'The budget spreadsheet is due next Wednesday.'},
  {id:'gift',text:'A pottery mug was chosen as the birthday gift.'},
  {id:'recipe',text:'The pancake recipe uses oat flour.'},
  {id:'weather',text:'A frost warning is expected overnight.'},
  {id:'art',text:'The sketchbook is on the top shelf.'}
];
export const heldoutQueries=[
  {text:'What herbal beverage is liked later in the day?',relevant:'tea'},
  {text:'Where does the shuttle to the gallery depart?',relevant:'bus'},
  {text:'Where is the waterproof coat kept?',relevant:'jacket'},
  {text:'When is the Tuesday design session?',relevant:'meet'},
  {text:'What soup is planned for the evening meal?',relevant:'meal'},
  {text:'How often is the fern watered?',relevant:'plant'},
  {text:'Where did the stars book come from?',relevant:'book'},
  {text:'What color is the cycling head protection?',relevant:'bike'},
  {text:'Which seating area is on the concert tickets?',relevant:'music'},
  {text:'What path was selected for the walk?',relevant:'hike'},
  {text:'Which toy does the dog like best?',relevant:'pet'},
  {text:'Where is the photographic equipment battery charging?',relevant:'camera'},
  {text:'When is the online language lesson?',relevant:'language'},
  {text:'What part must be replaced in the lamp?',relevant:'repair'},
  {text:'What time does the coastal train leave?',relevant:'travel'},
  {text:'When is the financial worksheet due?',relevant:'work'},
  {text:'What ceramic present was selected?',relevant:'gift'},
  {text:'What flour is in the pancake recipe?',relevant:'recipe'},
  {text:'What cold-weather alert is expected tonight?',relevant:'weather'},
  {text:'Where can the drawing notebook be found?',relevant:'art'}
];
// Some negatives share a topic or words with a note, but request an absent fact.
export const heldoutNoAnswerQueries=[
  'How much sugar goes in the mint tea?',
  'What is the museum bus fare?',
  'Who bought the rain jacket?',
  'What building hosts the design meeting?',
  'How many carrots go into the soup?',
  'What fertilizer is used on the fern?',
  'When must the library book be returned?',
  'How much did the concert tickets cost?',
  'What breed is the dog?',
  'What is the account balance at the bank?',
  'How deep is the ocean trench?',
  'Who invented the electric motor?'
];
