import {parentPort,workerData} from 'node:worker_threads';
import Ajv2020 from 'ajv/dist/2020.js';
import AjvDraft7 from 'ajv';
import addFormats from 'ajv-formats';

try{
  const {schema,args,compileOnly}=workerData;
  const dialect=schema.$schema;
  if(dialect!==undefined&&!['https://json-schema.org/draft/2020-12/schema','http://json-schema.org/draft-07/schema#','https://json-schema.org/draft-07/schema#'].includes(dialect))throw new Error('Unsupported dialect');
  const Validator=dialect?.includes('draft-07')?AjvDraft7:Ajv2020;
  // Unknown keywords and formats fail closed. No remote loading or data mutation.
  const ajv=new Validator({strict:false,strictSchema:true,validateFormats:true,allErrors:false,ownProperties:true});
  addFormats(ajv);
  const validate=ajv.compile(schema);
  // Async validators return a Promise, which must never be treated as a pass.
  if(validate.$async)throw new Error('Asynchronous schemas are unsupported');
  if(compileOnly){parentPort.postMessage({status:'valid'});}else{
  const valid=validate(args);
  if(typeof valid!=='boolean')throw new Error('Invalid validation result');
  parentPort.postMessage({status:valid?'valid':'invalid'});
  }
}catch{parentPort.postMessage({status:'unsupported'});}
