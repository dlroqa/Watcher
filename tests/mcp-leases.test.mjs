import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {acquireMcpLease,releaseMcpLease} from '../server/mcp-leases.mjs';
import {createUser,issueSession} from '../server/auth.mjs';
import {buildApp} from '../server/index.mjs';

test('MCP leases are shared across database connections, released and expire after a crash',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-leases-')),path=join(dir,'watcher.sqlite');
  const first=openDatabase(path),second=openDatabase(path);
  try{
    const a=acquireMcpLease(first,1000),b=acquireMcpLease(second,1000);
    assert.ok(a&&b);assert.equal(acquireMcpLease(first,1001),null);
    releaseMcpLease(second,a);const c=acquireMcpLease(first,1002);assert.ok(c);
    assert.equal(acquireMcpLease(second,1003),null);
    const d=acquireMcpLease(second,31001);assert.ok(d);
    assert.equal(acquireMcpLease(first,31001),null);
  }finally{first.close();second.close();rmSync(dir,{recursive:true,force:true});}
});

test('separate Watcher instances share the outbound MCP concurrency ceiling',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-instances-')),path=join(dir,'watcher.sqlite');
  const first=openDatabase(path),second=openDatabase(path);let releaseFirst,releaseSecond,startFirst,startSecond;
  const makeFactory=(started,release)=>()=>({request:async message=>{if(message.method==='initialize'){started();await new Promise(resolve=>release(resolve));return {jsonrpc:'2.0',id:message.id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}};}return {jsonrpc:'2.0',id:message.id,result:{tools:[]}};},notify:async()=>{}});
  const startedFirst=new Promise(resolve=>{startFirst=resolve;}),startedSecond=new Promise(resolve=>{startSecond=resolve;});
  const appA=buildApp(first,{mcpTransportFactory:makeFactory(startFirst,resolve=>{releaseFirst=resolve;})}),appB=buildApp(second,{mcpTransportFactory:makeFactory(startSecond,resolve=>{releaseSecond=resolve;})});
  try{
    const admin=await createUser(first,'admin','admin-password-long','admin');
    first.prepare('INSERT INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('connection','Fixture','https://example.com/mcp');
    const headers={cookie:`watcher_session=${issueSession(first,admin.id)}`,'x-watcher-request':'1'},url='/api/admin/mcp-connections/connection/check';
    const pendingA=appA.inject({method:'POST',url,headers,payload:{}});await startedFirst;
    const pendingB=appB.inject({method:'POST',url,headers,payload:{}});await startedSecond;
    const blocked=await appB.inject({method:'POST',url,headers,payload:{}});assert.equal(blocked.statusCode,429);
    releaseFirst();assert.equal((await pendingA).statusCode,200);
    releaseSecond();assert.equal((await pendingB).statusCode,200);
    assert.equal(first.prepare('SELECT count(*) AS count FROM mcp_leases').get().count,0);
  }finally{releaseFirst?.();releaseSecond?.();await appA.close();await appB.close();rmSync(dir,{recursive:true,force:true});}
});
