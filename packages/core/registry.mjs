import Ajv from 'ajv';
import addFormats from 'ajv-formats';

// Manifests are trusted-host declarations, never permission grants or sandbox claims.
function connectorManifest(value){
  const validId=id=>typeof id==='string'&&id.length<=64&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id);
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!(value.version===2?['id','version','environment','operations','implementationRevision']:['id','version','environment','operations']).includes(key))||!validId(value.id)||![1,2].includes(value.version)||!['browser','server'].includes(value.environment))throw new Error('Invalid connector manifest');
  const manifest={id:value.id,version:value.version,environment:value.environment};
  if(value.version===2){if(typeof value.implementationRevision!=='string'||value.implementationRevision.length>128||!/^[a-zA-Z0-9][a-zA-Z0-9._:+-]*$/.test(value.implementationRevision))throw new Error('Invalid connector manifest revision');manifest.implementationRevision=value.implementationRevision;}
  if(value.operations!==undefined){
    if(!Array.isArray(value.operations)||value.operations.length>32)throw new Error('Invalid connector operations');
    if(value.version===2&&!value.operations.length)throw new Error('Invalid connector operations');
    const ids=new Set(),operations=[];
    for(const operation of value.operations){
      if(!operation||typeof operation!=='object'||Array.isArray(operation)||Object.keys(operation).some(key=>!(value.version===2?['id','description','effect','inputSchema','outputSchema']:['id','description','effect']).includes(key))||!validId(operation.id)||ids.has(operation.id)||typeof operation.description!=='string'||!operation.description.trim()||operation.description.length>256||/[\p{Cc}]/u.test(operation.description)||!['read-only','writes','unknown'].includes(operation.effect))throw new Error('Invalid connector operation');
      const result={id:operation.id,description:operation.description,effect:operation.effect};
      if(value.version===2){
        for(const key of ['inputSchema','outputSchema']){
          const schema=operation[key];
          if(!schema||typeof schema!=='object'||Array.isArray(schema))throw new Error('Invalid connector operation schema');
          let json;try{json=JSON.stringify(schema);}catch{throw new Error('Invalid connector operation schema');}
          if(typeof json!=='string'||new TextEncoder().encode(json).length>16384)throw new Error('Invalid connector operation schema');
          const copy=JSON.parse(json),pending=[copy];
          while(pending.length){const node=pending.pop();if(!node||typeof node!=='object')continue;if(Object.hasOwn(node,'$async')||Object.hasOwn(node,'$ref'))throw new Error('Invalid connector operation schema');for(const child of Object.values(node))pending.push(child);}
          result[key]=copy;
        }
      }
      ids.add(operation.id);operations.push(Object.freeze(result));
    }
    manifest.operations=Object.freeze(operations);
  }
  if(value.version===2&&!manifest.operations)throw new Error('Invalid connector operations');
  return Object.freeze(manifest);
}

export class ConnectorRegistry {
  #entries = new Map();
  #active = 0;
  #limits;
  constructor({maxConcurrent=4,timeoutMs=15000,maxInputBytes=65536,maxOutputBytes=262144}={}) {
    for(const [name,value,maximum] of [['maxConcurrent',maxConcurrent,32],['timeoutMs',timeoutMs,30000],['maxInputBytes',maxInputBytes,1048576],['maxOutputBytes',maxOutputBytes,1048576]]) if(!Number.isInteger(value)||value<1||value>maximum) throw new Error(`Invalid ${name}`);
    this.#limits={maxConcurrent,timeoutMs,maxInputBytes,maxOutputBytes};
  }
  register(manifest, adapter) {
    const safeManifest=connectorManifest(manifest);
    if (this.#entries.has(safeManifest.id)) throw new Error('Duplicate connector');
    const validators=new Map();
    if(safeManifest.version===2){
      const ajv=new Ajv({strict:true,allErrors:false});addFormats(ajv);
      try{for(const operation of safeManifest.operations)validators.set(operation.id,{input:ajv.compile(operation.inputSchema),output:ajv.compile(operation.outputSchema)});}
      catch{throw new Error('Invalid connector operation schema');}
    }
    this.#entries.set(safeManifest.id, {manifest:safeManifest, adapter, validators, retired:false, active:new Set()});
  }
  list() { return [...this.#entries.values()].map(x => ({...x.manifest,...(x.manifest.operations?{operations:x.manifest.operations.map(operation=>JSON.parse(JSON.stringify(operation)))}:{}),available: !x.retired && typeof x.adapter?.execute === 'function'})); }
  // Retirement is permanent for this registry instance. Running adapters are
  // cancelled cooperatively and retain their slot until they settle.
  retire(id) {
    const entry=this.#entries.get(id);
    if(!entry)return false;
    if(!entry.retired){entry.retired=true;for(const controller of entry.active)controller.abort();}
    return true;
  }
  async execute(id, input, context) {
    return this.#execute(id,input,context,null);
  }
  async executeOperation(id, operationId, input, context) {
    return this.#execute(id,input,context,operationId);
  }
  async #execute(id, input, context, operationId) {
    const entry = this.#entries.get(id);
    if (!entry || entry.retired || typeof entry.adapter?.execute !== 'function') throw new Error('Connector unavailable');
    if (typeof context?.actorId!=='string'||!context.actorId || context.environment !== entry.manifest.environment || !Array.isArray(context.grants)||!context.grants.includes(id)) throw new Error('Access denied');
    let validators=null;
    if(entry.manifest.version===2){
      if(typeof operationId!=='string'||!Array.isArray(context.operationGrants)||!context.operationGrants.includes(operationId))throw new Error('Access denied');
      validators=entry.validators.get(operationId);
      if(!validators)throw new Error('Connector operation unavailable');
    }else if(operationId!==null)throw new Error('Connector operation unavailable');
    const signal=context.signal,authorize=context.authorize;
    if(authorize!==undefined&&typeof authorize!=='function')throw new Error('Invalid connector authorization check');
    if(signal!==undefined&&!(signal instanceof AbortSignal))throw new Error('Invalid connector cancellation signal');
    if(signal?.aborted) throw new Error('Connector cancelled');
    const snapshot=(value,limit,direction)=>{let json;try{json=JSON.stringify(value);}catch{throw new Error('Connector data must be JSON serializable');}if(typeof json!=='string')throw new Error('Connector data must be JSON serializable');if(new TextEncoder().encode(json).length>limit)throw new Error(`Connector ${direction} limit exceeded`);return JSON.parse(json);};
    const safeContext={actorId:context.actorId,environment:context.environment,grants:[...context.grants],...(validators?{operationId}: {})};
    const safeInput=snapshot(input,this.#limits.maxInputBytes,'input');
    if(validators&&!validators.input(safeInput))throw new Error('Invalid connector operation input');
    // Serialization can invoke caller code. Recheck lifecycle state before
    // reserving a slot or starting the adapter.
    if(entry.retired)throw new Error('Connector unavailable');
    if(signal?.aborted)throw new Error('Connector cancelled');
    if(this.#active>=this.#limits.maxConcurrent)throw new Error('Connector concurrency limit exceeded');
    this.#active++;
    const controller=new AbortController();
    entry.active.add(controller);
    const cancel=()=>controller.abort();
    signal?.addEventListener('abort',cancel,{once:true});
    const timer=setTimeout(cancel,this.#limits.timeoutMs);
    let onAbort;
    const stopped=new Promise((_,reject)=>{onAbort=()=>reject(new Error('Connector cancelled or timed out'));controller.signal.addEventListener('abort',onAbort,{once:true});});
    const task=Promise.resolve().then(()=>{if(controller.signal.aborted)throw new Error('Connector cancelled or timed out');if(authorize){let allowed=false;try{allowed=authorize()===true;}catch{}if(!allowed)throw new Error('Access denied');if(controller.signal.aborted)throw new Error('Connector cancelled or timed out');}return entry.adapter.execute(safeInput,{...safeContext,signal:controller.signal});}).then(output=>{
      // A cooperative adapter may settle after cancellation; its result is stale.
      if(controller.signal.aborted)throw new Error('Connector cancelled or timed out');
      const safeOutput=snapshot(output,this.#limits.maxOutputBytes,'output');
      if(controller.signal.aborted)throw new Error('Connector cancelled or timed out');
      if(validators&&!validators.output(safeOutput))throw new Error('Invalid connector operation output');
      return safeOutput;
    });
    // A timed-out adapter keeps its slot until it actually settles; timeout is cooperative.
    const settled=()=>{entry.active.delete(controller);this.#active--;};
    task.then(settled,settled);
    try {return await Promise.race([task,stopped]);}
    finally {clearTimeout(timer);signal?.removeEventListener('abort',cancel);controller.signal.removeEventListener('abort',onAbort);}
  }
}
