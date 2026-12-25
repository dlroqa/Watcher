import {ConnectorRegistry} from '../packages/core/registry.mjs';
import {sessionUser} from './auth.mjs';
import {createHash} from 'node:crypto';

// Stable across object key order; array order is part of the declaration.
function canonical(value){if(Array.isArray(value))return `[${value.map(canonical).join(',')}]`;if(value&&typeof value==='object')return `{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;return JSON.stringify(value);}
export function connectorOperationFingerprint(connector,operation){return createHash('sha256').update(canonical([connector.id,connector.version,connector.environment,connector.implementationRevision,operation])).digest('hex');}

// No adapter is registered for MCP until its security and execution gates are complete.
export function createConnectorCatalog(){
  const registry=new ConnectorRegistry();
  registry.register({id:'remote-mcp',version:1,environment:'server'});
  return registry;
}

// Call inside the caller's write transaction so revocation and its epoch are atomic.
export function revokeConnectorGrant(db,id,userId){
  db.prepare('INSERT INTO connector_grant_epochs(connector_id,user_id,epoch) VALUES(?,?,1) ON CONFLICT(connector_id,user_id) DO UPDATE SET epoch=epoch+1').run(id,userId);
  db.prepare('DELETE FROM connector_grants WHERE connector_id=? AND user_id=?').run(id,userId);
}
export function revokeAllConnectorGrants(db,userId){
  const grants=db.prepare('SELECT connector_id FROM connector_grants WHERE user_id=?').all(userId);
  for(const grant of grants)revokeConnectorGrant(db,grant.connector_id,userId);
}

// The session token comes from the authenticated request, never from connector input.
export async function executeAuthorizedConnector(db,registry,sessionToken,id,input,signal){
  return executeAuthorized(db,registry,sessionToken,id,null,input,signal);
}
export async function executeAuthorizedConnectorOperation(db,registry,sessionToken,id,operationId,input,signal){
  if(typeof operationId!=='string'||!operationId)throw new Error('Access denied');
  return executeAuthorized(db,registry,sessionToken,id,operationId,input,signal);
}
async function executeAuthorized(db,registry,sessionToken,id,operationId,input,signal){
  if(signal!==undefined&&!(signal instanceof AbortSignal))throw new Error('Invalid cancellation signal');
  const actorId=sessionUser(db,sessionToken)?.id;
  if(!actorId)throw new Error('Access denied');
  const getGrant=()=>db.prepare('SELECT g.connector_id,COALESCE(e.epoch,0) AS epoch FROM connector_grants g JOIN users u ON u.id=g.user_id LEFT JOIN connector_grant_epochs e ON e.connector_id=g.connector_id AND e.user_id=g.user_id WHERE u.id=? AND u.suspended=0 AND g.connector_id=?').get(actorId,id);
  const grant=getGrant();
  if(!grant)throw new Error('Access denied');
  const manifest=registry.list().find(item=>item.id===id&&item.environment==='server'&&item.available);
  if(!manifest)throw new Error('Connector unavailable');
  if(operationId!==null&&(manifest.version!==2||!manifest.operations?.some(operation=>operation.id===operationId)))throw new Error('Connector operation unavailable');
  const fingerprint=operationId===null?null:connectorOperationFingerprint(manifest,manifest.operations.find(operation=>operation.id===operationId));
  const getOperationGrant=()=>db.prepare('SELECT COALESCE(e.epoch,0) AS epoch FROM connector_operation_grants g JOIN connector_operation_bindings b ON b.connector_id=g.connector_id AND b.user_id=g.user_id AND b.operation_id=g.operation_id LEFT JOIN connector_operation_epochs e ON e.connector_id=g.connector_id AND e.user_id=g.user_id AND e.operation_id=g.operation_id WHERE g.connector_id=? AND g.user_id=? AND g.operation_id=? AND b.manifest_hash=?').get(id,actorId,operationId,fingerprint);
  const operationGrant=operationId===null?null:getOperationGrant();
  if(operationId!==null&&!operationGrant)throw new Error('Access denied');
  const controller=new AbortController(),cancel=()=>controller.abort();
  const authorized=()=>sessionUser(db,sessionToken)?.id===actorId&&getGrant()?.epoch===grant.epoch&&(operationId===null||getOperationGrant()?.epoch===operationGrant.epoch);
  if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
  const timer=setInterval(()=>{try{if(authorized())return;}catch{}controller.abort();},1000);timer.unref();
  try{
    const context={actorId,environment:'server',grants:[id],signal:controller.signal,authorize:authorized};
    const result=operationId===null?await registry.execute(id,input,context):await registry.executeOperation(id,operationId,input,{...context,operationGrants:[operationId]});
    if(!authorized())throw new Error('Access denied');
    return result;
  }finally{clearInterval(timer);signal?.removeEventListener('abort',cancel);}
}
