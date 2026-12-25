import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {validateMcpArguments,preflightMcpSchema} from '../server/mcp-schema.mjs';

test('MCP schemas validate 2020-12 and draft-07 without changing arguments',async()=>{
  const schema={type:'object',properties:{name:{type:'string',minLength:2}},required:['name'],additionalProperties:false};
  assert.equal(await validateMcpArguments(schema,{name:'ok'}),'valid');
  assert.equal(await validateMcpArguments(schema,{name:'x'}),'invalid');
  assert.equal(await validateMcpArguments(schema,{name:'ok',extra:true}),'invalid');
  assert.equal(await validateMcpArguments({...schema,$schema:'http://json-schema.org/draft-07/schema#'},{name:'ok'}),'valid');
  assert.equal(await validateMcpArguments({$schema:'https://example.com/schema',type:'object'},{}),'unsupported');
  assert.equal(await validateMcpArguments({$ref:'https://example.com/schema'},{}),'unsupported');
  const email={type:'object',properties:{address:{type:'string',format:'email'}}};
  assert.equal(await validateMcpArguments(email,{address:'person@example.com'}),'valid');
  assert.equal(await validateMcpArguments(email,{address:'not-an-email'}),'invalid');
  assert.equal(await validateMcpArguments({type:'object',properties:{value:{type:'string',format:'unknown-format'}}},{value:'anything'}),'unsupported');
  assert.equal(await validateMcpArguments({type:'object',unknownConstraint:true},{}),'unsupported');
});
test('expensive schemas cannot block the main server thread',async()=>{
  const schema={type:'object',properties:{value:{type:'string',pattern:'^(a+)+$'}}};
  assert.equal(await validateMcpArguments(schema,{value:'a'.repeat(5000)+'!'}),'unsupported');
  const controller=new AbortController();controller.abort();
  assert.equal(await validateMcpArguments(schema,{},controller.signal),'cancelled');
});


test('asynchronous schemas fail closed for both valid and invalid arguments',async()=>{
  const schema={$async:true,type:'object',properties:{name:{type:'string'}},required:['name']};
  for(const dialect of [undefined,'http://json-schema.org/draft-07/schema#']){
    const candidate=dialect?{...schema,$schema:dialect}:schema;
    assert.equal(await validateMcpArguments(candidate,{name:'valid'}),'unsupported');
    assert.equal(await validateMcpArguments(candidate,{name:42}),'unsupported');
  }
});


test('schema validation retains its slot until the worker terminates',async()=>{
  for(const trigger of ['message','abort','message-then-abort']){
    let release,terminated=0,finished=false;const gate=new Promise(resolve=>{release=resolve;}),worker=new EventEmitter();
    worker.terminate=()=>{terminated++;return gate;};
    const controller=new AbortController(),pending=validateMcpArguments({type:'object'},{},controller.signal,{workerFactory:()=>worker}).then(result=>{finished=true;return result;});
    if(trigger==='abort')controller.abort();else{worker.emit('message',{status:'valid'});if(trigger==='message-then-abort')controller.abort();}
    await new Promise(resolve=>setImmediate(resolve));assert.equal(terminated,1);assert.equal(finished,false);
    release();assert.equal(await pending,trigger==='message'?'valid':'cancelled');
  }
});

test('a worker termination failure cannot authorize a tool call',async()=>{
  const worker=new EventEmitter();worker.terminate=async()=>{throw new Error('termination failed');};
  const pending=validateMcpArguments({type:'object'},{},undefined,{workerFactory:()=>worker});worker.emit('message',{status:'valid'});
  assert.equal(await pending,'unsupported');
});

test('MCP schema preflight compiles without validating a fabricated result',async()=>{
  assert.equal(await preflightMcpSchema({type:'object',required:['value'],properties:{value:{type:'string'}}}),'valid');
  assert.equal(await preflightMcpSchema({type:'object',unknownConstraint:true}),'unsupported');
  assert.equal(await preflightMcpSchema({$async:true,type:'object'}),'unsupported');
  const controller=new AbortController();controller.abort();assert.equal(await preflightMcpSchema({type:'object'},controller.signal),'cancelled');
});
