import {parentPort,workerData} from 'node:worker_threads';
import Ajv2020 from 'ajv/dist/2020.js';
import AjvDraft7 from 'ajv';

try{
  const {schema,args}=workerData;
  const dialect=schema.$schema;
  if(dialect!==undefined&&!['https://json-schema.org/draft/2020-12/schema','http://json-schema.org/draft-07/schema#','https://json-schema.org/draft-07/schema#'].includes(dialect))throw new Error('Unsupported dialect');
  const Validator=dialect?.includes('draft-07')?AjvDraft7:Ajv2020;
  // No remote schema loader, coercion, defaults, data removal, or format execution.
  const ajv=new Validator({strict:false,validateFormats:false,allErrors:false,ownProperties:true});
  const valid=ajv.compile(schema)(args);
  parentPort.postMessage({status:valid?'valid':'invalid'});
}catch{parentPort.postMessage({status:'unsupported'});}
