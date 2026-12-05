import assert from 'node:assert/strict';
import {createServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {z} from 'zod/v4';
import {createMcpClient} from '../server/mcp-client.mjs';
import {createMcpTransport} from '../server/mcp-transport.mjs';
import {validateMcpArguments} from '../server/mcp-schema.mjs';

const dir=mkdtempSync(join(tmpdir(),'watcher-sdk-'));
try{
  const key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=mcp.test','-addext','subjectAltName=DNS:mcp.test'],{stdio:'ignore'});
  const ca=readFileSync(cert);
  for(const enableJsonResponse of [true,false]){
    const sdk=new McpServer({name:'watcher-interop',version:'1.0.0'});
    sdk.registerTool('greet',{description:'Greet a person',inputSchema:{name:z.string()}},async({name})=>({content:[{type:'text',text:`Hello, ${name}!`}]}));
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:()=>randomUUID(),enableJsonResponse});
    await sdk.connect(transport);
    const server=createServer({key:readFileSync(key),cert:ca},(req,res)=>{transport.handleRequest(req,res).catch(()=>{if(!res.headersSent)res.writeHead(500);res.end();});});
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const endpoint=`https://mcp.test:${server.address().port}/mcp`;
    const client=createMcpClient(createMcpTransport(endpoint,{}, {ca,resolveEndpoint:async value=>({url:new URL(value),address:'127.0.0.1'})}));
    try{
      await client.initialize();
      const tools=await client.listTools(),tool=tools.find(item=>item.name==='greet');
      assert.ok(tool);assert.equal(await validateMcpArguments(tool.inputSchema,{name:'Watcher'}),'valid');
      assert.equal(await validateMcpArguments(tool.inputSchema,{name:42}),'invalid');
      const result=await client.callTool('greet',{name:'Watcher'});
      assert.equal(result.content[0].text,'Hello, Watcher!');
      await client.close();
      console.log(`Official SDK interoperability passed (${enableJsonResponse?'JSON':'SSE'}).`);
    }finally{await sdk.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  }
}finally{rmSync(dir,{recursive:true,force:true});}
