import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,statSync,chmodSync,existsSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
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
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('session','user',9999999999999);
    db.prepare('INSERT INTO mcp_approvals VALUES(?,?,?,?,?,?)').run('ticket','user','session','mcp','context',9999999999999);
    db.prepare('INSERT INTO mcp_approvals VALUES(?,?,?,?,?,?)').run('orphan-ticket','user','missing-session','mcp','context',9999999999999);
    db.prepare('INSERT INTO invitations VALUES(?,?,?,?,NULL)').run('invite','token','admin',9999999999999);
    db.prepare('INSERT INTO cloud_chat_leases VALUES(?,?)').run('active-cloud-chat',9999999999999);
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
      assert.equal(restoredDb.prepare('SELECT count(*) AS n FROM sessions').get().n,1);
      assert.equal(restoredDb.prepare('SELECT count(*) AS n FROM mcp_approvals').get().n,2);
      assert.equal(restoredDb.prepare('SELECT expires_at FROM cloud_chat_leases WHERE id=?').get('active-cloud-chat').expires_at,9999999999999);
    } finally {restoredDb.close();}
    const safe=join(dir,'safe.sqlite');
    const command=spawnSync(process.execPath,['server/backup.mjs','restore',snapshot,safe,'--invalidate-access'],{encoding:'utf8'});
    assert.equal(command.status,0,command.stderr);
    const safeDb=openDatabase(safe);
    try{
      assert.equal(safeDb.prepare('SELECT count(*) AS n FROM sessions').get().n,0);
      assert.equal(safeDb.prepare('SELECT count(*) AS n FROM mcp_approvals').get().n,0);
      assert.equal(safeDb.prepare('SELECT expires_at FROM cloud_chat_leases WHERE id=?').get('active-cloud-chat').expires_at,9999999999999);
      assert.equal(safeDb.prepare('SELECT expires_at FROM invitations WHERE id=?').get('invite').expires_at,0);
      assert.equal(safeDb.prepare('SELECT count(*) AS n FROM mcp_grants').get().n,1);
    }finally{safeDb.close();}
    assert.throws(()=>restoreDatabase(snapshot,restored));
    const invalid=join(dir,'invalid.sqlite');writeFileSync(invalid,'not sqlite');
    assert.throws(()=>restoreDatabase(invalid,join(dir,'bad-output.sqlite')));
    assert.equal(readFileSync(invalid,'utf8'),'not sqlite');
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

test('backup and restore reject destination sidecars, including dangling symlinks',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-backup-sidecars-')),source=join(dir,'source.sqlite'),snapshot=join(dir,'snapshot.sqlite');const db=openDatabase(source);
  try{
    backupDatabase(source,snapshot);
    for(const suffix of ['-wal','-shm','-journal'])for(const symlink of [false,true]){
      const target=join(dir,`destination-${suffix.slice(1)}-${symlink}.sqlite`),sidecar=target+suffix;
      if(symlink)symlinkSync(join(dir,'missing-target'),sidecar);else writeFileSync(sidecar,'fixture');
      assert.throws(()=>backupDatabase(source,target),/sidecar/);assert.throws(()=>restoreDatabase(snapshot,target),/sidecar/);
      assert.equal(existsSync(target),false);if(!symlink)assert.equal(readFileSync(sidecar,'utf8'),'fixture');
    }
    const dangling=join(dir,'dangling.sqlite');backupDatabase(source,dangling);symlinkSync(join(dir,'missing-target'),dangling+'-wal');
    assert.throws(()=>restoreDatabase(dangling,join(dir,'unused.sqlite')),/standalone snapshot/);
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

test('restore rejects an integrity-clean snapshot with orphaned foreign keys',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-backup-orphans-')),source=join(dir,'source.sqlite'),snapshot=join(dir,'snapshot.sqlite'),destination=join(dir,'destination.sqlite');
  const db=openDatabase(source);
  try{
    db.prepare('INSERT INTO users(id,username,password_hash,role) VALUES(?,?,?,?)').run('admin','admin','test-hash','admin');
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('session','admin',9999999999999);
    backupDatabase(source,snapshot);
    const altered=new DatabaseSync(snapshot);
    try{altered.exec("PRAGMA foreign_keys=OFF; DELETE FROM users WHERE id='admin';");assert.equal(altered.prepare('PRAGMA integrity_check').get().integrity_check,'ok');assert.ok(altered.prepare('PRAGMA foreign_key_check').get());}finally{altered.close();}
    assert.throws(()=>restoreDatabase(snapshot,destination),/foreign-key check failed/);
    assert.throws(()=>restoreDatabase(snapshot,destination,{invalidateAccess:true}),/foreign-key check failed/);
    assert.throws(()=>new DatabaseSync(destination,{readOnly:true}));
    assert.throws(()=>backupDatabase(snapshot,join(dir,'invalid-backup.sqlite')),/foreign-key check failed/);
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

test('access invalidation supports snapshots predating MCP approvals',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-old-restore-')),source=join(dir,'old.sqlite'),destination=join(dir,'restored.sqlite');
  try{
    const old=new DatabaseSync(source);
    try{old.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES(1); CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES('user'); CREATE TABLE providers(id TEXT PRIMARY KEY); CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),expires_at INTEGER); INSERT INTO sessions VALUES('token','user',9999999999999);");}finally{old.close();}
    restoreDatabase(source,destination,{invalidateAccess:true});
    const restored=new DatabaseSync(destination,{readOnly:true});try{assert.equal(restored.prepare('SELECT count(*) AS n FROM sessions').get().n,0);assert.equal(restored.prepare('SELECT count(*) AS n FROM users').get().n,1);}finally{restored.close();}
    const incomplete=new DatabaseSync(source);try{incomplete.exec('INSERT INTO schema_migrations VALUES(23)');}finally{incomplete.close();}
    assert.throws(()=>restoreDatabase(source,join(dir,'invalid.sqlite'),{invalidateAccess:true}),/MCP approval table is missing/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
