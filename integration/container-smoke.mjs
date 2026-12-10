import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '/app/server/database.mjs';
import {backupDatabase,restoreDatabase} from '/app/server/backup.mjs';
import {encryptCredential,decryptCredential} from '/app/server/secrets.mjs';
import {validateMcpArguments} from '/app/server/mcp-schema.mjs';

assert.notEqual(process.getuid(),0,'production container must run as a non-root user');
const schema={type:'object',properties:{value:{type:'string',format:'email'}},required:['value']};
assert.equal(await validateMcpArguments(schema,{value:'test@example.com'}),'valid');
assert.equal(await validateMcpArguments(schema,{value:'invalid'}),'invalid');
const dir=mkdtempSync(join(tmpdir(),'watcher-container-smoke-'));
try{
  const source=join(dir,'source.sqlite'),backup=join(dir,'backup.sqlite'),restored=join(dir,'restored.sqlite'),key='ab'.repeat(32);
  const db=openDatabase(source);
  try{
    db.prepare('INSERT INTO mcp_connections(id,name,endpoint,credential_ciphertext) VALUES(?,?,?,?)').run('fixture','Fixture','https://example.com/mcp',encryptCredential('synthetic','mcp:fixture',key));
    backupDatabase(source,backup);
  }finally{db.close();}
  restoreDatabase(backup,restored);
  assert.equal(statSync(restored).mode&0o777,0o600);
  const reopened=openDatabase(restored);
  try{const row=reopened.prepare('SELECT credential_ciphertext FROM mcp_connections WHERE id=?').get('fixture');assert.equal(decryptCredential(row.credential_ciphertext,'mcp:fixture',key),'synthetic');}finally{reopened.close();}
  console.log('Production container schema validation and backup/restore passed.');
}finally{rmSync(dir,{recursive:true,force:true});}
