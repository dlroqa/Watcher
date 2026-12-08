import test from 'node:test';
import assert from 'node:assert/strict';
import {validateMcpArguments} from '../server/mcp-schema.mjs';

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
