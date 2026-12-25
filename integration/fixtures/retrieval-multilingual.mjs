// Authored, synthetic examples. Labels represent intended records, not truth.
// Short queries are intentionally ambiguous and favor literal phrase matching.
export const multilingualDocuments=[
  {id:'chinese',text:'上海办公室周五下午关闭。'},
  {id:'japanese',text:'東京都の図書館は月曜休館。'},
  {id:'korean',text:'서울도서관은 화요일에 문을 닫습니다.'},
  {id:'thai',text:'ห้องสมุดเปิดทุกวันจันทร์'},
  {id:'russian',text:'Встреча команды состоится во вторник.'},
  {id:'spanish',text:'La reunión del equipo será el jueves.'},
  {id:'arabic',text:'يفتح المتحف يوم السبت.'},
  {id:'english',text:'The cartography folder is beside the parking map.'}
];
export const multilingualQueries=[
  {text:'办公室',relevant:'chinese'},
  {text:'図書館',relevant:'japanese'},
  {text:'도서관',relevant:'korean'},
  {text:'ห้องสมุด',relevant:'thai'},
  {text:'команды',relevant:'russian'},
  {text:'reunión',relevant:'spanish'},
  {text:'المتحف',relevant:'arabic'},
  {text:'cartography',relevant:'english'}
];
// The first two represent ambiguous substring collisions, not actual answers
// to the intended subjects (art collection and public park respectively).
export const multilingualNoAnswerQueries=['art','park','京都天気','صيدلية'];
