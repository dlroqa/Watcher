import {spawn} from 'node:child_process';
import {isAbsolute,dirname} from 'node:path';

// The allowlist is supplied by trusted server code at startup, never by a
// request. This is a supervisor for trusted workers, not a security sandbox.
export class TrustedConnectorRunner{
  #workers;#active=0;#limits;
  constructor({workers,maxConcurrent=2,timeoutMs=15000,maxInputBytes=65536,maxOutputBytes=262144}={}){
    if(!(workers instanceof Map)||[...workers].some(([id,path])=>typeof id!=='string'||!/^[a-z0-9-]+$/.test(id)||typeof path!=='string'||!isAbsolute(path)||!path.endsWith('.mjs')))throw new Error('Invalid trusted worker allowlist');
    for(const [name,value,max] of [['maxConcurrent',maxConcurrent,16],['timeoutMs',timeoutMs,30000],['maxInputBytes',maxInputBytes,1048576],['maxOutputBytes',maxOutputBytes,1048576]])if(!Number.isInteger(value)||value<1||value>max)throw new Error(`Invalid ${name}`);
    this.#workers=new Map(workers);this.#limits={maxConcurrent,timeoutMs,maxInputBytes,maxOutputBytes};
  }
  async execute(id,input,{signal}={}){
    const path=this.#workers.get(id);
    if(!path)throw new Error('Trusted worker unavailable');
    if(signal!==undefined&&!(signal instanceof AbortSignal))throw new Error('Invalid cancellation signal');
    if(process.platform==='win32')throw new Error('Trusted worker supervision is unavailable on this platform');
    if(signal?.aborted)throw new Error('Trusted worker cancelled');
    let encoded;try{encoded=JSON.stringify(input);}catch{throw new Error('Worker input must be JSON serializable');}
    if(typeof encoded!=='string')throw new Error('Worker input must be JSON serializable');
    if(Buffer.byteLength(encoded)>this.#limits.maxInputBytes)throw new Error('Worker input limit exceeded');
    // JSON serialization can invoke caller code that cancels the request.
    if(signal?.aborted)throw new Error('Trusted worker cancelled');
    if(this.#active>=this.#limits.maxConcurrent)throw new Error('Trusted worker concurrency limit exceeded');
    this.#active++;
    return await new Promise((resolve,reject)=>{
      let child;
      try{child=spawn(process.execPath,['--max-old-space-size=64',path],{cwd:dirname(path),env:{},stdio:['pipe','pipe','ignore'],detached:true,windowsHide:true});}
      catch{this.#active--;reject(new Error('Trusted worker could not start'));return;}
      let bytes=0,failure=null,settled=false;const chunks=[];
      const stop=reason=>{if(!failure)failure=reason;try{if(child.pid)process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch{try{child.kill('SIGKILL');}catch{}}};
      const cancel=()=>stop('Trusted worker cancelled');
      const timer=setTimeout(()=>stop('Trusted worker timed out'),this.#limits.timeoutMs);
      signal?.addEventListener('abort',cancel,{once:true});
      if(signal?.aborted)cancel();
      child.on('error',()=>{if(!failure)failure='Trusted worker could not start';});
      // The leader may exit successfully while descendants keep running or
      // hold its output pipe open. Clean up its group on every exit, not just
      // on timeout or cancellation. Escaped process groups remain outside our control.
      child.once('exit',()=>{try{if(child.pid)process.kill(-child.pid,'SIGKILL');}catch{}});
      child.stdin.on('error',()=>{});
      child.stdout.on('data',chunk=>{bytes+=chunk.length;if(bytes>this.#limits.maxOutputBytes){stop('Worker output limit exceeded');return;}chunks.push(chunk);});
      child.once('close',code=>{
        if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);this.#active--;
        if(failure){reject(new Error(failure));return;}
        if(code!==0){reject(new Error('Trusted worker failed'));return;}
        try{const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));resolve(value);}catch{reject(new Error('Trusted worker returned invalid JSON'));}
      });
      child.stdin.end(encoded);
    });
  }
}
