import {Worker} from 'node:worker_threads';

// Remote schemas can contain expensive expressions or recursion. Compile and
// validate off the server event loop with bounded time and V8 heap.
export function validateMcpArguments(schema,args,signal){
  if(signal?.aborted)return Promise.resolve('cancelled');
  return new Promise(resolve=>{
    const worker=new Worker(new URL('./mcp-schema-worker.mjs',import.meta.url),{workerData:{schema,args},resourceLimits:{maxOldGenerationSizeMb:32,maxYoungGenerationSizeMb:8,stackSizeMb:2}});
    let settled=false;
    const finish=status=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);worker.terminate().catch(()=>{});resolve(status);};
    const abort=()=>finish('cancelled');
    const timer=setTimeout(()=>finish('unsupported'),3000);
    signal?.addEventListener('abort',abort,{once:true});
    worker.once('message',message=>finish(['valid','invalid','unsupported'].includes(message?.status)?message.status:'unsupported'));
    worker.once('error',()=>finish('unsupported'));
    worker.once('exit',()=>finish('unsupported'));
    if(signal?.aborted)abort();
  });
}
