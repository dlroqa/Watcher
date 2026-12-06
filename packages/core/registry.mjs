export class ConnectorRegistry {
  #entries = new Map();
  #active = 0;
  #limits;
  constructor({maxConcurrent=4,timeoutMs=15000,maxInputBytes=65536,maxOutputBytes=262144}={}) {
    for(const [name,value,maximum] of [['maxConcurrent',maxConcurrent,32],['timeoutMs',timeoutMs,30000],['maxInputBytes',maxInputBytes,1048576],['maxOutputBytes',maxOutputBytes,1048576]]) if(!Number.isInteger(value)||value<1||value>maximum) throw new Error(`Invalid ${name}`);
    this.#limits={maxConcurrent,timeoutMs,maxInputBytes,maxOutputBytes};
  }
  register(manifest, adapter) {
    if (!manifest || typeof manifest.id !== 'string' || !/^[a-z0-9-]+$/.test(manifest.id) || !['browser','server'].includes(manifest.environment) || manifest.version !== 1) throw new Error('Invalid connector manifest');
    if (this.#entries.has(manifest.id)) throw new Error('Duplicate connector');
    this.#entries.set(manifest.id, {manifest: Object.freeze({...manifest}), adapter, retired:false, active:new Set()});
  }
  list() { return [...this.#entries.values()].map(x => ({...x.manifest, available: !x.retired && typeof x.adapter?.execute === 'function'})); }
  // Retirement is permanent for this registry instance. Running adapters are
  // cancelled cooperatively and retain their slot until they settle.
  retire(id) {
    const entry=this.#entries.get(id);
    if(!entry)return false;
    if(!entry.retired){entry.retired=true;for(const controller of entry.active)controller.abort();}
    return true;
  }
  async execute(id, input, context) {
    const entry = this.#entries.get(id);
    if (!entry || entry.retired || typeof entry.adapter?.execute !== 'function') throw new Error('Connector unavailable');
    if (typeof context?.actorId!=='string'||!context.actorId || context.environment !== entry.manifest.environment || !Array.isArray(context.grants)||!context.grants.includes(id)) throw new Error('Access denied');
    if(context.signal?.aborted) throw new Error('Connector cancelled');
    const snapshot=(value,limit,direction)=>{let json;try{json=JSON.stringify(value);}catch{throw new Error('Connector data must be JSON serializable');}if(typeof json!=='string')throw new Error('Connector data must be JSON serializable');if(new TextEncoder().encode(json).length>limit)throw new Error(`Connector ${direction} limit exceeded`);return JSON.parse(json);};
    const safeInput=snapshot(input,this.#limits.maxInputBytes,'input');
    const safeContext={actorId:context.actorId,environment:context.environment,grants:[...context.grants]};
    if(this.#active>=this.#limits.maxConcurrent)throw new Error('Connector concurrency limit exceeded');
    this.#active++;
    const controller=new AbortController();
    entry.active.add(controller);
    const cancel=()=>controller.abort();
    context.signal?.addEventListener('abort',cancel,{once:true});
    const timer=setTimeout(cancel,this.#limits.timeoutMs);
    let onAbort;
    const stopped=new Promise((_,reject)=>{onAbort=()=>reject(new Error('Connector cancelled or timed out'));controller.signal.addEventListener('abort',onAbort,{once:true});});
    const task=Promise.resolve().then(()=>{if(controller.signal.aborted)throw new Error('Connector cancelled or timed out');return entry.adapter.execute(safeInput,{...safeContext,signal:controller.signal});}).then(output=>{
      return snapshot(output,this.#limits.maxOutputBytes,'output');
    });
    // A timed-out adapter keeps its slot until it actually settles; timeout is cooperative.
    const settled=()=>{entry.active.delete(controller);this.#active--;};
    task.then(settled,settled);
    try {return await Promise.race([task,stopped]);}
    finally {clearTimeout(timer);context.signal?.removeEventListener('abort',cancel);controller.signal.removeEventListener('abort',onAbort);}
  }
}
