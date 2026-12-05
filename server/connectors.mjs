import {ConnectorRegistry} from '../packages/core/registry.mjs';

// No adapter is registered for MCP until its security and execution gates are complete.
export function createConnectorCatalog(){
  const registry=new ConnectorRegistry();
  registry.register({id:'remote-mcp',version:1,environment:'server'});
  return registry;
}
