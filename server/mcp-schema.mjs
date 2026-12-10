import {Worker} from 'node:worker_threads';

// Remote schemas can contain expensive expressions or recursion. Compile and
// validate off the server event loop with bounded time and V8 heap.
function runSchemaWorker(schema,args,compileOnly,signal,{workerFactory=(url,options)=>new Worker(url,options)}={}){
  if(signal?.aborted)return Promise.resolve('cancelled');
  return new Promise(resolve=>{
    const worker=workerFactory(new URL('./mcp-schema-worker.mjs',import.meta.url),{workerData:{schema,args,compileOnly},resourceLimits:{maxOldGenerationSizeMb:32,maxYoungGenerationSizeMb:8,stackSizeMb:2}});
    let settled=false;
    const finish=status=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);Promise.resolve().then(()=>worker.terminate()).then(()=>resolve(signal?.aborted?'cancelled':status),()=>resolve('unsupported'));};
    const abort=()=>finish('cancelled');
    const timer=setTimeout(()=>finish('unsupported'),3000);
    signal?.addEventListener('abort',abort,{once:true});
    worker.once('message',message=>finish(['valid','invalid','unsupported'].includes(message?.status)?message.status:'unsupported'));
    worker.once('error',()=>finish('unsupported'));
    worker.once('exit',()=>finish('unsupported'));
    if(signal?.aborted)abort();
  });
}

export function validateMcpArguments(schema,args,signal,options){return runSchemaWorker(schema,args,false,signal,options);}
export function preflightMcpSchema(schema,signal,options){return runSchemaWorker(schema,undefined,true,signal,options);}
