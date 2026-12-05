import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,statSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {backupDatabase,restoreDatabase} from '../server/backup.mjs';
import {encryptCredential,decryptCredential} from '../server/secrets.mjs';

test('backup captures committed WAL data and restore refuses to overwrite',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-backup-'));
  const source=join(dir,'live.sqlite'),snapshot=join(dir,'snapshot.sqlite'),restored=join(dir,'restored.sqlite');
  const db=openDatabase(source);
  try {
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('test','committed');
    const key='12'.repeat(32);
    db.prepare('INSERT INTO users(id,username,password_hash,role) VALUES(?,?,?,?)').run('admin','admin','test-hash','admin');
    db.prepare('INSERT INTO users(id,username,password_hash,role) VALUES(?,?,?,?)').run('user','user','test-hash','user');
    db.prepare('INSERT INTO mcp_connections(id,name,endpoint,credential_ciphertext) VALUES(?,?,?,?)').run('mcp','Fixture','https://example.com/mcp',encryptCredential('secret','mcp:mcp',key));
    db.prepare('INSERT INTO mcp_grants(connection_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run('mcp','user','admin',1);
    backupDatabase(source,snapshot);
    assert.equal(statSync(snapshot).mode&0o777,0o600);
    assert.throws(()=>backupDatabase(source,snapshot));
    chmodSync(snapshot,0o644);
    restoreDatabase(snapshot,restored);
    assert.equal(statSync(restored).mode&0o777,0o600);
    const restoredDb=openDatabase(restored);
    try {
      assert.equal(restoredDb.prepare('SELECT value FROM settings WHERE key=?').get('test').value,'committed');
      const credential=restoredDb.prepare('SELECT credential_ciphertext FROM mcp_connections WHERE id=?').get('mcp').credential_ciphertext;
      assert.equal(decryptCredential(credential,'mcp:mcp',key),'secret');
      assert.equal(restoredDb.prepare('SELECT count(*) AS n FROM mcp_grants WHERE connection_id=? AND user_id=?').get('mcp','user').n,1);
    } finally {restoredDb.close();}
    assert.throws(()=>restoreDatabase(snapshot,restored));
    const invalid=join(dir,'invalid.sqlite');writeFileSync(invalid,'not sqlite');
    assert.throws(()=>restoreDatabase(invalid,join(dir,'bad-output.sqlite')));
    assert.equal(readFileSync(invalid,'utf8'),'not sqlite');
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
