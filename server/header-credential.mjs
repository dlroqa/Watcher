import {validateHeaderValue} from 'node:http';

// Validate without exposing the supplied value in an error message.
export function validHeaderCredential(value){
  if(typeof value!=='string'||!value||value.length>4096)return false;
  try{validateHeaderValue('authorization',value);return true;}catch{return false;}
}
