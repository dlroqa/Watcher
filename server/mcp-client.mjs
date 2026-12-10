// Protocol layer only: the caller must provide a bounded, authenticated transport.
// This module does not authorize users or enable remote connector execution.
const VERSION='2025-11-25';
const SUPPORTED_VERSIONS=new Set([VERSION,'2025-06-18']);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

export function createMcpClient(transport){
  if(typeof transport?.request!=='function'||typeof transport?.notify!=='function')throw new Error('Invalid MCP transport');
  let ready=false,initializing=false,nextId=1,toolsEnabled=false,closed=false,closePromise,negotiatedVersion;
  const lifecycle=new AbortController();
  function effectiveSignal(signal){if(signal!==undefined&&!(signal instanceof AbortSignal))throw new Error('Invalid MCP cancellation signal');return signal?AbortSignal.any([signal,lifecycle.signal]):lifecycle.signal;}
  function checkActive(signal){if(closed||signal.aborted)throw new Error('MCP client closed or request cancelled');}
  async function request(method,params,signal){
    const active=effectiveSignal(signal);checkActive(active);
    const id=nextId++;
    const response=await transport.request({jsonrpc:'2.0',id,method,params},{signal:active,protocolVersion:method==='initialize'?undefined:negotiatedVersion});
    checkActive(active);
    if(!object(response)||response.jsonrpc!=='2.0'||response.id!==id||('result' in response)===('error' in response))throw new Error('Invalid MCP response');
    if('error' in response)throw new Error('MCP server returned an error');
    if(!object(response.result))throw new Error('Invalid MCP result');
    return response.result;
  }
  function requireReady(){if(closed)throw new Error('MCP client closed');if(!ready)throw new Error('MCP client is not initialized');if(!toolsEnabled)throw new Error('MCP server does not support tools');}
  async function close(){if(!closed){closed=true;ready=false;lifecycle.abort();closePromise=Promise.resolve().then(()=>transport.close?.());}await closePromise;}
  return {
    close,
    async initialize(signal){
      if(closed)throw new Error('MCP client closed');
      if(ready||initializing)throw new Error('MCP client already initialized or initializing');
      initializing=true;
      try{
        const result=await request('initialize',{protocolVersion:VERSION,capabilities:{},clientInfo:{name:'watcher',version:'0.0.2'}},signal);
        if(!SUPPORTED_VERSIONS.has(result.protocolVersion)||!object(result.capabilities)||!object(result.serverInfo)||typeof result.serverInfo.name!=='string'||typeof result.serverInfo.version!=='string')throw new Error('Unsupported or invalid MCP initialization');
        const active=effectiveSignal(signal);checkActive(active);negotiatedVersion=result.protocolVersion;
        await transport.notify({jsonrpc:'2.0',method:'notifications/initialized'},{signal:active,protocolVersion:negotiatedVersion});
        checkActive(active);
        toolsEnabled=object(result.capabilities.tools);ready=true;
      }catch(error){
        // A failed handshake can already have created a remote session. Close
        // once and preserve the original error even if cleanup also fails.
        try{await close();}catch{}
        throw error;
      }finally{initializing=false;}
    },
    async listTools(signal){
      requireReady();const tools=[],names=new Set(),cursors=new Set();let cursor;
      for(let page=0;page<10;page++){
        const result=await request('tools/list',cursor===undefined?{}:{cursor},signal);
        if(!Array.isArray(result.tools))throw new Error('Invalid MCP tool list');
        for(const tool of result.tools){
          if(!object(tool)||typeof tool.name!=='string'||!/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name)||(tool.description!==undefined&&typeof tool.description!=='string')||!object(tool.inputSchema)||(tool.outputSchema!==undefined&&!object(tool.outputSchema))||names.has(tool.name))throw new Error('Invalid MCP tool');
          names.add(tool.name);tools.push(tool);if(tools.length>100)throw new Error('MCP tool limit exceeded');
        }
        if(result.nextCursor===undefined)return tools;
        if(typeof result.nextCursor!=='string'||!result.nextCursor||result.nextCursor.length>1024||cursors.has(result.nextCursor))throw new Error('Invalid MCP cursor');
        cursors.add(result.nextCursor);cursor=result.nextCursor;
      }
      throw new Error('MCP page limit exceeded');
    },
    async callTool(name,args,signal){
      requireReady();
      if(typeof name!=='string'||!/^[A-Za-z0-9_.-]{1,128}$/.test(name)||!object(args))throw new Error('Invalid MCP tool call');
      const result=await request('tools/call',{name,arguments:args},signal);
      if(!Array.isArray(result.content)||(result.isError!==undefined&&typeof result.isError!=='boolean')||(result.structuredContent!==undefined&&!object(result.structuredContent)))throw new Error('Invalid MCP tool result');
      return result;
    }
  };
}
