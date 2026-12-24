import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {encryptCredential,decryptCredential} from '../server/secrets.mjs';

test('version 1 databases upgrade without losing accounts, sessions, providers or usage',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-migrate-')),path=join(dir,'watcher.sqlite'),key='34'.repeat(32);
  try{
    const old=new DatabaseSync(path);
    old.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY);
      CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('admin','user')),suspended INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,expires_at INTEGER NOT NULL);
      CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE providers(id TEXT PRIMARY KEY,name TEXT NOT NULL,endpoint TEXT NOT NULL,credential_ciphertext TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE models(id TEXT PRIMARY KEY,provider_id TEXT NOT NULL REFERENCES providers(id),model_id TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE usage_daily(user_id TEXT NOT NULL REFERENCES users(id),day TEXT NOT NULL,requests INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(user_id,day));
      CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,actor_id TEXT REFERENCES users(id),action TEXT NOT NULL,created_at INTEGER NOT NULL);
      INSERT INTO schema_migrations VALUES(1);
      INSERT INTO users VALUES('user','user','hash','admin',0);
      INSERT INTO sessions VALUES('session','user',9999999999999);
      INSERT INTO settings VALUES('setting','original');`);
    old.prepare('INSERT INTO providers VALUES(?,?,?,?,?)').run('provider','Provider','https://example.com/chat',encryptCredential('secret','provider',key),1);
    old.exec("INSERT INTO models VALUES('model','provider','example',1); INSERT INTO usage_daily VALUES('user','2026-12-05',7);");old.close();
    for(let i=0;i<2;i++){
      const db=openDatabase(path);
      try{
        assert.equal(db.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);
        assert.equal(db.prepare('SELECT username FROM users WHERE id=?').get('user').username,'user');
        assert.equal(db.prepare('SELECT user_id FROM sessions WHERE token_hash=?').get('session').user_id,'user');
        assert.equal(db.prepare('SELECT requests FROM usage_daily WHERE user_id=?').get('user').requests,7);
        assert.equal(decryptCredential(db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get('provider').credential_ciphertext,'provider',key),'secret');
        assert.equal(db.prepare('SELECT model_id FROM models WHERE id=?').get('model').model_id,'example');
        db.prepare('INSERT OR IGNORE INTO mcp_connections(id,name,endpoint) VALUES(?,?,?)').run('mcp','MCP','https://example.com/mcp');
        assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
      }finally{db.close();}
    }
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('a newer database schema is rejected without altering its version or records',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-newer-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.prepare('INSERT INTO settings VALUES(?,?)').run('marker','keep');db.prepare('INSERT INTO schema_migrations VALUES(?)').run(999);db.close();
    assert.throws(()=>openDatabase(path),/not supported by this version/);
    const raw=new DatabaseSync(path,{readOnly:true});try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,999);assert.equal(raw.prepare('SELECT value FROM settings WHERE key=?').get('marker').value,'keep');}finally{raw.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('a failed provider-evidence migration rolls back schema and data',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-migrate-fail-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);
    db.exec("INSERT INTO settings(key,value) VALUES('marker','preserved'); DROP TABLE model_checks; DELETE FROM schema_migrations WHERE version>=15; CREATE TRIGGER fail_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=15 BEGIN SELECT RAISE(ABORT,'fixture migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/fixture migration failure/);
    const raw=new DatabaseSync(path);
    try{
      assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,14);
      assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='model_checks'").get().n,0);
      assert.equal(raw.prepare("SELECT value FROM settings WHERE key='marker'").get().value,'preserved');
      raw.exec('DROP TRIGGER fail_migration');
    }finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('embedding authorization epoch migration rolls back and can be retried',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-epoch-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);
    db.exec("INSERT INTO settings VALUES('epoch-marker','preserved'); DROP TABLE model_security_epochs; DELETE FROM schema_migrations WHERE version>=17; CREATE TRIGGER fail_epoch BEFORE INSERT ON schema_migrations WHEN NEW.version=17 BEGIN SELECT RAISE(ABORT,'epoch migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/epoch migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,16);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='model_security_epochs'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='epoch-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_epoch');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('MCP grant epoch migration rolls back and can be retried',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-epoch-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('mcp-epoch-marker','preserved'); DROP TABLE mcp_grant_epochs; DELETE FROM schema_migrations WHERE version>=18; CREATE TRIGGER fail_mcp_epoch BEFORE INSERT ON schema_migrations WHEN NEW.version=18 BEGIN SELECT RAISE(ABORT,'MCP epoch migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/MCP epoch migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,17);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='mcp_grant_epochs'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='mcp-epoch-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_mcp_epoch');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('MCP connection epoch migration rolls back and can be retried',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-connection-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('connection-epoch-marker','preserved'); DROP TABLE mcp_connection_epochs; DROP TABLE admin_role_epochs; DELETE FROM schema_migrations WHERE version>=19; CREATE TRIGGER fail_connection_epoch BEFORE INSERT ON schema_migrations WHEN NEW.version=19 BEGIN SELECT RAISE(ABORT,'connection epoch migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/connection epoch migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,18);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='mcp_connection_epochs'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='connection-epoch-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_connection_epoch');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('provider security epoch migration rolls back and can be retried',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-provider-epoch-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('provider-epoch-marker','preserved'); DROP TABLE provider_security_epochs; DELETE FROM schema_migrations WHERE version>=20; CREATE TRIGGER fail_provider_epoch BEFORE INSERT ON schema_migrations WHEN NEW.version=20 BEGIN SELECT RAISE(ABORT,'provider epoch migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/provider epoch migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,19);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='provider_security_epochs'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='provider-epoch-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_provider_epoch');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('provider option security triggers migrate atomically',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-provider-option-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('option-marker','preserved'); DROP TRIGGER provider_security_option_insert; DROP TRIGGER provider_security_option_update; DROP TRIGGER provider_security_option_delete; DELETE FROM schema_migrations WHERE version>=21; CREATE TRIGGER fail_option_epoch BEFORE INSERT ON schema_migrations WHEN NEW.version=21 BEGIN SELECT RAISE(ABORT,'option epoch migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/option epoch migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,20);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'provider_security_option_%'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='option-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_option_epoch');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('custom discovery path migration rolls back and can be retried',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-discovery-path-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('discovery-marker','preserved'); DROP TABLE provider_discovery_options; DELETE FROM schema_migrations WHERE version>=22; CREATE TRIGGER fail_discovery_path BEFORE INSERT ON schema_migrations WHEN NEW.version=22 BEGIN SELECT RAISE(ABORT,'discovery path migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/discovery path migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,21);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='provider_discovery_options'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='discovery-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_discovery_path');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('MCP approval migration rolls back and can be retried',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-approval-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('approval-marker','preserved'); DROP TABLE mcp_approvals; DELETE FROM schema_migrations WHERE version>=23; CREATE TRIGGER fail_mcp_approvals BEFORE INSERT ON schema_migrations WHEN NEW.version=23 BEGIN SELECT RAISE(ABORT,'MCP approval migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/MCP approval migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,22);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='mcp_approvals'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='approval-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_mcp_approvals');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('optional provider credential schema marker rolls back and retries',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-optional-credential-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('credential-marker','preserved'); DELETE FROM schema_migrations WHERE version>=24; CREATE TRIGGER fail_optional_credential BEFORE INSERT ON schema_migrations WHEN NEW.version=24 BEGIN SELECT RAISE(ABORT,'optional credential migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/optional credential migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,23);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='credential-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_optional_credential');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('approval revocation cleanup migration rolls back and can be retried',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-approval-cleanup-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('cleanup-marker','preserved'); DROP TRIGGER mcp_approval_session_delete; DROP TRIGGER mcp_approval_grant_delete; DROP TRIGGER mcp_approval_grant_update; DROP TRIGGER mcp_approval_connection_update; DROP INDEX mcp_approvals_session; DROP INDEX mcp_approvals_connection_user; DELETE FROM schema_migrations WHERE version>=25; CREATE TRIGGER fail_approval_cleanup BEFORE INSERT ON schema_migrations WHEN NEW.version=25 BEGIN SELECT RAISE(ABORT,'approval cleanup migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/approval cleanup migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,24);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'mcp_approval_%'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='cleanup-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_approval_cleanup');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'mcp_approval_%'").get().n,4);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('model access policy migration rolls back and preserves the open default',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-model-access-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('model-access-marker','preserved'); DROP TABLE model_access_grants; DROP TABLE model_restrictions; DELETE FROM schema_migrations WHERE version>=26; CREATE TRIGGER fail_model_access BEFORE INSERT ON schema_migrations WHEN NEW.version=26 BEGIN SELECT RAISE(ABORT,'model access migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/model access migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,25);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('model_access_grants','model_restrictions')").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='model-access-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_model_access');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare('SELECT count(*) AS n FROM model_restrictions').get().n,0);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('provider authentication migration rolls back and preserves existing data',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-auth-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('auth-marker','preserved'); DROP TABLE provider_auth_options; DELETE FROM schema_migrations WHERE version>=27; CREATE TRIGGER fail_auth BEFORE INSERT ON schema_migrations WHEN NEW.version=27 BEGIN SELECT RAISE(ABORT,'authentication migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/authentication migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,26);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='provider_auth_options'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='auth-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_auth');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('MCP tool policy migration rolls back and keeps existing connections unrestricted',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-policy-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('policy-marker','preserved'); INSERT INTO mcp_connections(id,name,endpoint) VALUES('existing','Existing','https://example.com/mcp'); DROP TABLE mcp_tool_allowlist; DROP TABLE mcp_tool_restrictions; DELETE FROM schema_migrations WHERE version>=28; CREATE TRIGGER fail_mcp_policy BEFORE INSERT ON schema_migrations WHEN NEW.version=28 BEGIN SELECT RAISE(ABORT,'MCP policy migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/MCP policy migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,27);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('mcp_tool_allowlist','mcp_tool_restrictions')").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='policy-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_mcp_policy');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare('SELECT count(*) AS n FROM mcp_tool_restrictions').get().n,0);assert.equal(recovered.prepare('SELECT count(*) AS n FROM mcp_connections').get().n,1);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('MCP account tool policy migration rolls back and leaves existing grants unrestricted',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-mcp-user-policy-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('user-policy-marker','preserved'); INSERT INTO users VALUES('user','user','hash','admin',0); INSERT INTO mcp_connections(id,name,endpoint) VALUES('existing','Existing','https://example.com/mcp'); INSERT INTO mcp_grants VALUES('existing','user','user',1); DROP TABLE mcp_user_tool_allowlist; DROP TABLE mcp_user_tool_restrictions; DELETE FROM schema_migrations WHERE version>=29; CREATE TRIGGER fail_mcp_user_policy BEFORE INSERT ON schema_migrations WHEN NEW.version=29 BEGIN SELECT RAISE(ABORT,'MCP user policy migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/MCP user policy migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,28);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('mcp_user_tool_allowlist','mcp_user_tool_restrictions')").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='user-policy-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_mcp_user_policy');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare('SELECT count(*) AS n FROM mcp_user_tool_restrictions').get().n,0);assert.equal(recovered.prepare('SELECT count(*) AS n FROM mcp_grants').get().n,1);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('model context limit migration rolls back and preserves existing model defaults',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-context-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('context-marker','preserved'); INSERT INTO providers VALUES('provider','Fixture','https://example.com/v1/chat','',1); INSERT INTO models VALUES('model','provider','fixture',1); DROP TABLE model_context_limits; DELETE FROM schema_migrations WHERE version>=30; CREATE TRIGGER fail_model_context BEFORE INSERT ON schema_migrations WHEN NEW.version=30 BEGIN SELECT RAISE(ABORT,'model context migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/model context migration failure/);
    const raw=new DatabaseSync(path);
    try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,29);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='model_context_limits'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='context-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_model_context');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare('SELECT count(*) AS n FROM model_context_limits').get().n,0);assert.equal(recovered.prepare('SELECT count(*) AS n FROM models').get().n,1);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('operation-grant migration rolls back atomically and preserves existing grants',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-operation-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO users VALUES('admin','admin','hash','admin',0); INSERT INTO connector_grants VALUES('fixture','admin','admin',1); DROP TABLE connector_operation_grants; DROP TABLE connector_operation_epochs; DELETE FROM schema_migrations WHERE version>=31; CREATE TRIGGER fail_operation_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=31 BEGIN SELECT RAISE(ABORT,'operation migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/operation migration failure/);
    const raw=new DatabaseSync(path);assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,30);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='connector_operation_grants'").get().n,0);raw.exec('DROP TRIGGER fail_operation_migration');raw.close();
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare('SELECT count(*) AS n FROM connector_grants').get().n,1);assert.equal(recovered.prepare('SELECT count(*) AS n FROM connector_operation_grants').get().n,0);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('schema 32 leaves old operation grants inactive until an administrator reauthorizes them',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-binding-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO users VALUES('admin','admin','hash','admin',0); INSERT INTO connector_grants VALUES('fixture','admin','admin',1); INSERT INTO connector_operation_grants VALUES('fixture','admin','lookup','admin',1); DROP TABLE connector_operation_bindings; DELETE FROM schema_migrations WHERE version>=32; CREATE TRIGGER fail_binding_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=32 BEGIN SELECT RAISE(ABORT,'binding migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/binding migration failure/);
    const raw=new DatabaseSync(path);assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,31);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='connector_operation_bindings'").get().n,0);raw.exec('DROP TRIGGER fail_binding_migration');raw.close();
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare('SELECT count(*) AS n FROM connector_operation_grants').get().n,1);assert.equal(recovered.prepare('SELECT count(*) AS n FROM connector_operation_bindings').get().n,0);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('model revision migration rolls back on failure and preserves existing models',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-model-revision-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO providers VALUES('provider','Fixture','https://example.com/chat','',1); INSERT INTO models VALUES('model','provider','fixture',1); DROP TABLE model_revisions; DELETE FROM schema_migrations WHERE version>=33; CREATE TRIGGER fail_revision BEFORE INSERT ON schema_migrations WHEN NEW.version=33 BEGIN SELECT RAISE(ABORT,'revision migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/revision migration failure/);
    const raw=new DatabaseSync(path);try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,32);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='model_revisions'").get().n,0);assert.equal(raw.prepare('SELECT count(*) AS n FROM models').get().n,1);raw.exec('DROP TRIGGER fail_revision');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare('SELECT count(*) AS n FROM model_revisions').get().n,0);assert.equal(recovered.prepare('SELECT count(*) AS n FROM models').get().n,1);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('synthetic check policy migration rolls back and preserves settings',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-check-epoch-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('max_output_tokens','12'); DROP TRIGGER synthetic_check_setting_insert; DROP TRIGGER synthetic_check_setting_update; DROP TRIGGER synthetic_check_setting_delete; DROP TABLE synthetic_check_epochs; DELETE FROM schema_migrations WHERE version>=34; CREATE TRIGGER fail_check_epoch BEFORE INSERT ON schema_migrations WHEN NEW.version=34 BEGIN SELECT RAISE(ABORT,'check policy migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/check policy migration failure/);
    const raw=new DatabaseSync(path);try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,33);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='synthetic_check_epochs'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='max_output_tokens'").get().value,'12');raw.exec('DROP TRIGGER fail_check_epoch');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare("SELECT value FROM settings WHERE key='max_output_tokens'").get().value,'12');}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('provider administration lease migration rolls back and preserves existing local leases',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-provider-lease-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO local_inference_leases VALUES('existing',123); DROP TABLE provider_admin_leases; DELETE FROM schema_migrations WHERE version>=35; CREATE TRIGGER fail_provider_lease BEFORE INSERT ON schema_migrations WHEN NEW.version=35 BEGIN SELECT RAISE(ABORT,'provider lease migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/provider lease migration failure/);
    const raw=new DatabaseSync(path);try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,34);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='provider_admin_leases'").get().n,0);assert.equal(raw.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,1);raw.exec('DROP TRIGGER fail_provider_lease');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare('SELECT count(*) AS n FROM local_inference_leases').get().n,1);assert.equal(recovered.prepare('SELECT count(*) AS n FROM provider_admin_leases').get().n,0);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('audit actor index migration rolls back and can be retried',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-audit-index-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('audit-index-marker','preserved'); DROP INDEX audit_logs_actor_id; DELETE FROM schema_migrations WHERE version>=36; CREATE TRIGGER fail_audit_index BEFORE INSERT ON schema_migrations WHEN NEW.version=36 BEGIN SELECT RAISE(ABORT,'audit index migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/audit index migration failure/);
    const raw=new DatabaseSync(path);try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,35);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name='audit_logs_actor_id'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='audit-index-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_audit_index');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name='audit_logs_actor_id'").get().n,1);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('cloud chat capacity migration rolls back and can be retried',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-cloud-chat-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('cloud-chat-marker','preserved'); DROP TABLE cloud_chat_leases; DELETE FROM schema_migrations WHERE version>=37; CREATE TRIGGER fail_cloud_chat BEFORE INSERT ON schema_migrations WHEN NEW.version=37 BEGIN SELECT RAISE(ABORT,'cloud chat migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/cloud chat migration failure/);
    const raw=new DatabaseSync(path);try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,36);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='cloud_chat_leases'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='cloud-chat-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_cloud_chat');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare('SELECT count(*) AS n FROM cloud_chat_leases').get().n,0);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('model check run migration rolls back and can be retried',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-check-run-migrate-')),path=join(dir,'watcher.sqlite');
  try{
    const db=openDatabase(path);db.exec("INSERT INTO settings VALUES('check-run-marker','preserved'); DROP TABLE model_check_runs; DELETE FROM schema_migrations WHERE version>=38; CREATE TRIGGER fail_check_run BEFORE INSERT ON schema_migrations WHEN NEW.version=38 BEGIN SELECT RAISE(ABORT,'check run migration failure'); END;");db.close();
    assert.throws(()=>openDatabase(path),/check run migration failure/);
    const raw=new DatabaseSync(path);try{assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,37);assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='model_check_runs'").get().n,0);assert.equal(raw.prepare("SELECT value FROM settings WHERE key='check-run-marker'").get().value,'preserved');raw.exec('DROP TRIGGER fail_check_run');}finally{raw.close();}
    const recovered=openDatabase(path);try{assert.equal(recovered.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,38);assert.equal(recovered.prepare('SELECT count(*) AS n FROM model_check_runs').get().n,0);}finally{recovered.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});
