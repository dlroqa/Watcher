import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
let text='';for await(const chunk of process.stdin)text+=chunk;
const input=JSON.parse(text);
if(input.mode==='hang')setInterval(()=>{},1000);
else if(input.mode==='descendant'){
  const child=spawn(process.execPath,['-e',"setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'escaped'),1800)",input.marker],{stdio:'ignore'});
  writeFileSync(input.ready,String(child.pid));setInterval(()=>{},1000);
}
else if(input.mode==='exit-with-descendant'){
  const child=spawn(process.execPath,['-e',"setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'escaped'),1800)",input.marker],{stdio:'ignore'});
  child.unref();process.stdout.write(JSON.stringify({pid:child.pid}));
}
else if(input.mode==='crash')process.exit(1);
else if(input.mode==='malformed')process.stdout.write('not-json');
else if(input.mode==='large')process.stdout.write(JSON.stringify('x'.repeat(10000)));
else if(input.mode==='environment')process.stdout.write(JSON.stringify({secret:process.env.WATCHER_FIXTURE_SECRET??null}));
else process.stdout.write(JSON.stringify({value:input.value}));
