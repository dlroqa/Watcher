// A local selection snapshot, not proof of which weights the provider ran.
/** @param {any} value */
export function validModelRecord(value){
  return !!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>['provider','modelId','revision'].includes(key))&&typeof value.provider==='string'&&value.provider.length>0&&value.provider.length<=100&&typeof value.modelId==='string'&&value.modelId.length>0&&value.modelId.length<=200&&(value.revision===null||(typeof value.revision==='string'&&value.revision.length>0&&value.revision.length<=128));
}
/** @param {any} model */
export function modelRecord(model){
  const record={provider:model?.provider,modelId:model?.model_id,revision:model?.declaredRevision??null};
  return validModelRecord(record)?record:null;
}
