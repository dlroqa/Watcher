import {ConnectorRegistry} from '../packages/core/registry.mjs';

// No adapter is registered for MCP until its security and execution gates are complete.
export function createConnectorCatalog(){
  const registry=new ConnectorRegistry();
  registry.register({id:'remote-mcp',version:1,environment:'server'});
  return registry;
}

// actorId must come from a verified session. Never accept grants or runtime from a client.
export async function executeAuthorizedConnector(db,registry,actorId,id,input,signal){
  const grant=db.prepare('SELECT g.connector_id FROM connector_grants g JOIN users u ON u.id=g.user_id WHERE u.id=? AND u.suspended=0 AND g.connector_id=?').get(actorId,id);
  if(!grant)throw new Error('Access denied');
  const manifest=registry.list().find(item=>item.id===id&&item.environment==='server'&&item.available);
  if(!manifest)throw new Error('Connector unavailable');
  return registry.execute(id,input,{actorId,environment:'server',grants:[id],signal});
}
