import {ConnectorRegistry} from '../packages/core/registry.mjs';
import {sessionUser} from './auth.mjs';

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
  if(signal!==undefined&&!(signal instanceof AbortSignal))throw new Error('Invalid cancellation signal');
  const actorId=sessionUser(db,sessionToken)?.id;
  if(!actorId)throw new Error('Access denied');
  const getGrant=()=>db.prepare('SELECT g.connector_id,COALESCE(e.epoch,0) AS epoch FROM connector_grants g JOIN users u ON u.id=g.user_id LEFT JOIN connector_grant_epochs e ON e.connector_id=g.connector_id AND e.user_id=g.user_id WHERE u.id=? AND u.suspended=0 AND g.connector_id=?').get(actorId,id);
  const grant=getGrant();
  if(!grant)throw new Error('Access denied');
  const manifest=registry.list().find(item=>item.id===id&&item.environment==='server'&&item.available);
  if(!manifest)throw new Error('Connector unavailable');
  const controller=new AbortController(),cancel=()=>controller.abort();
  const authorized=()=>sessionUser(db,sessionToken)?.id===actorId&&getGrant()?.epoch===grant.epoch;
  if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
  const timer=setInterval(()=>{try{if(authorized())return;}catch{}controller.abort();},1000);timer.unref();
  try{
    const result=await registry.execute(id,input,{actorId,environment:'server',grants:[id],signal:controller.signal});
    if(!authorized())throw new Error('Access denied');
    return result;
  }finally{clearInterval(timer);signal?.removeEventListener('abort',cancel);}
}
