import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,openSync,closeSync} from 'node:fs';
import {dirname} from 'node:path';
export const CURRENT_SCHEMA_VERSION=38;
export function assertSupportedSchema(db,{allowEmpty=false}={}){
  const exists=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if(!exists){if(allowEmpty)return;throw new Error('Database schema version is missing');}
  const version=db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version;
  if(version===null){if(allowEmpty)return;throw new Error('Database schema version is missing');}
  if(!Number.isInteger(version)||version<1||version>CURRENT_SCHEMA_VERSION)throw new Error('Database schema is not supported by this version of Watcher');
}
export function openDatabase(path) {
  if(path!==':memory:') {
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    // Create new files privately before SQLite opens them; existing modes are preserved.
    closeSync(openSync(path,'a',0o600));
  }
  const db=new DatabaseSync(path);
  try{
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;');
  assertSupportedSchema(db,{allowEmpty:true});
  db.exec(`
  CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','user')), suspended INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS auth_epochs(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, epoch INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS admin_role_epochs(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,epoch INTEGER NOT NULL DEFAULT 0);
  CREATE TRIGGER IF NOT EXISTS user_role_epoch_update AFTER UPDATE OF role ON users WHEN OLD.role IS NOT NEW.role BEGIN
    INSERT INTO admin_role_epochs(user_id,epoch) VALUES(NEW.id,1) ON CONFLICT(user_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS synthetic_check_epochs(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS synthetic_check_setting_insert AFTER INSERT ON settings WHEN NEW.key='max_output_tokens' BEGIN
    INSERT INTO synthetic_check_epochs VALUES(1,1) ON CONFLICT(id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS synthetic_check_setting_update AFTER UPDATE ON settings WHEN (OLD.key='max_output_tokens' OR NEW.key='max_output_tokens') AND (OLD.key IS NOT NEW.key OR OLD.value IS NOT NEW.value) BEGIN
    INSERT INTO synthetic_check_epochs VALUES(1,1) ON CONFLICT(id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS synthetic_check_setting_delete AFTER DELETE ON settings WHEN OLD.key='max_output_tokens' BEGIN
    INSERT INTO synthetic_check_epochs VALUES(1,1) ON CONFLICT(id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS providers(id TEXT PRIMARY KEY, name TEXT NOT NULL, endpoint TEXT NOT NULL, credential_ciphertext TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS local_providers(provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS provider_security_epochs(provider_id TEXT PRIMARY KEY,epoch INTEGER NOT NULL DEFAULT 0);
  CREATE TRIGGER IF NOT EXISTS provider_security_insert AFTER INSERT ON providers BEGIN
    INSERT INTO provider_security_epochs VALUES(NEW.id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_security_delete AFTER DELETE ON providers BEGIN
    INSERT INTO provider_security_epochs VALUES(OLD.id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_security_update AFTER UPDATE OF enabled,endpoint,credential_ciphertext ON providers WHEN OLD.enabled IS NOT NEW.enabled OR OLD.endpoint IS NOT NEW.endpoint OR OLD.credential_ciphertext IS NOT NEW.credential_ciphertext BEGIN
    INSERT INTO provider_security_epochs VALUES(NEW.id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_security_local_insert AFTER INSERT ON local_providers BEGIN
    INSERT INTO provider_security_epochs VALUES(NEW.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_security_local_delete AFTER DELETE ON local_providers BEGIN
    INSERT INTO provider_security_epochs VALUES(OLD.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS local_inference_leases(id TEXT PRIMARY KEY,expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS provider_admin_leases(id TEXT PRIMARY KEY,expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS cloud_chat_leases(id TEXT PRIMARY KEY,expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS provider_options(provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE, output_limit_parameter TEXT NOT NULL CHECK(output_limit_parameter IN ('max_tokens','max_completion_tokens','none')));
  CREATE TRIGGER IF NOT EXISTS provider_security_option_insert AFTER INSERT ON provider_options BEGIN
    INSERT INTO provider_security_epochs VALUES(NEW.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_security_option_delete AFTER DELETE ON provider_options BEGIN
    INSERT INTO provider_security_epochs VALUES(OLD.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_security_option_update AFTER UPDATE OF output_limit_parameter ON provider_options WHEN OLD.output_limit_parameter IS NOT NEW.output_limit_parameter BEGIN
    INSERT INTO provider_security_epochs VALUES(NEW.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS provider_auth_options(provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,mode TEXT NOT NULL CHECK(mode IN ('bearer','api-key','x-api-key')));
  CREATE TRIGGER IF NOT EXISTS provider_security_auth_insert AFTER INSERT ON provider_auth_options BEGIN
    INSERT INTO provider_security_epochs VALUES(NEW.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_security_auth_delete AFTER DELETE ON provider_auth_options BEGIN
    INSERT INTO provider_security_epochs VALUES(OLD.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_security_auth_update AFTER UPDATE OF mode ON provider_auth_options WHEN OLD.mode IS NOT NEW.mode BEGIN
    INSERT INTO provider_security_epochs VALUES(NEW.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS provider_discovery_options(provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,path TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS provider_security_discovery_insert AFTER INSERT ON provider_discovery_options BEGIN
    INSERT INTO provider_security_epochs VALUES(NEW.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_security_discovery_delete AFTER DELETE ON provider_discovery_options BEGIN
    INSERT INTO provider_security_epochs VALUES(OLD.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_security_discovery_update AFTER UPDATE OF path ON provider_discovery_options WHEN OLD.path IS NOT NEW.path BEGIN
    INSERT INTO provider_security_epochs VALUES(NEW.provider_id,1) ON CONFLICT(provider_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS models(id TEXT PRIMARY KEY, provider_id TEXT NOT NULL REFERENCES providers(id), model_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS model_capabilities(model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,capability TEXT NOT NULL CHECK(capability IN ('chat','vision','tools','embeddings')),PRIMARY KEY(model_id,capability));
  CREATE TABLE IF NOT EXISTS model_security_epochs(model_id TEXT PRIMARY KEY,epoch INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS model_context_limits(model_id TEXT PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,max_messages INTEGER NOT NULL CHECK(max_messages BETWEEN 1 AND 50),max_json_chars INTEGER NOT NULL CHECK(max_json_chars BETWEEN 256 AND 100000));
  CREATE TRIGGER IF NOT EXISTS model_context_insert AFTER INSERT ON model_context_limits BEGIN
    INSERT INTO model_security_epochs VALUES(NEW.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS model_context_delete AFTER DELETE ON model_context_limits BEGIN
    INSERT INTO model_security_epochs VALUES(OLD.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS model_context_update AFTER UPDATE ON model_context_limits WHEN OLD.max_messages IS NOT NEW.max_messages OR OLD.max_json_chars IS NOT NEW.max_json_chars OR OLD.model_id IS NOT NEW.model_id BEGIN
    INSERT INTO model_security_epochs VALUES(OLD.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
    INSERT INTO model_security_epochs VALUES(NEW.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS model_restrictions(model_id TEXT PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS model_access_grants(model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,PRIMARY KEY(model_id,user_id));
  CREATE INDEX IF NOT EXISTS model_access_grants_user ON model_access_grants(user_id);
  CREATE TRIGGER IF NOT EXISTS model_access_restrict_insert AFTER INSERT ON model_restrictions BEGIN
    INSERT INTO model_security_epochs VALUES(NEW.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS model_access_restrict_delete AFTER DELETE ON model_restrictions BEGIN
    INSERT INTO model_security_epochs VALUES(OLD.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS model_access_grant_insert AFTER INSERT ON model_access_grants BEGIN
    INSERT INTO model_security_epochs VALUES(NEW.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS model_access_grant_delete AFTER DELETE ON model_access_grants BEGIN
    INSERT INTO model_security_epochs VALUES(OLD.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS model_access_grant_update AFTER UPDATE ON model_access_grants BEGIN
    INSERT INTO model_security_epochs VALUES(OLD.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
    INSERT INTO model_security_epochs VALUES(NEW.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS model_epoch_insert AFTER INSERT ON models BEGIN
    INSERT INTO model_security_epochs VALUES(NEW.id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS model_epoch_delete AFTER DELETE ON models BEGIN
    INSERT INTO model_security_epochs VALUES(OLD.id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS model_epoch_update AFTER UPDATE OF enabled,model_id,provider_id ON models WHEN OLD.enabled IS NOT NEW.enabled OR OLD.model_id IS NOT NEW.model_id OR OLD.provider_id IS NOT NEW.provider_id BEGIN
    INSERT INTO model_security_epochs VALUES(NEW.id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS embedding_epoch_insert AFTER INSERT ON model_capabilities WHEN NEW.capability='embeddings' BEGIN
    INSERT INTO model_security_epochs VALUES(NEW.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS embedding_epoch_delete AFTER DELETE ON model_capabilities WHEN OLD.capability='embeddings' BEGIN
    INSERT INTO model_security_epochs VALUES(OLD.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS embedding_epoch_update AFTER UPDATE ON model_capabilities WHEN OLD.capability='embeddings' OR NEW.capability='embeddings' BEGIN
    INSERT INTO model_security_epochs(model_id,epoch) SELECT OLD.model_id,1 WHERE OLD.capability='embeddings' ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
    INSERT INTO model_security_epochs(model_id,epoch) SELECT NEW.model_id,1 WHERE NEW.capability='embeddings' ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS provider_epoch_update AFTER UPDATE OF enabled ON providers WHEN OLD.enabled IS NOT NEW.enabled BEGIN
    INSERT INTO model_security_epochs(model_id,epoch) SELECT id,1 FROM models WHERE provider_id=NEW.id ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS local_provider_epoch_insert AFTER INSERT ON local_providers BEGIN
    INSERT INTO model_security_epochs(model_id,epoch) SELECT id,1 FROM models WHERE provider_id=NEW.provider_id ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS local_provider_epoch_delete AFTER DELETE ON local_providers BEGIN
    INSERT INTO model_security_epochs(model_id,epoch) SELECT id,1 FROM models WHERE provider_id=OLD.provider_id ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS model_checks(model_id TEXT PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,config_hash TEXT NOT NULL,checked_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS model_check_runs(model_id TEXT PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,run_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS model_revisions(model_id TEXT PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,revision TEXT NOT NULL CHECK(length(revision) BETWEEN 1 AND 128));
  CREATE TRIGGER IF NOT EXISTS model_revision_insert AFTER INSERT ON model_revisions BEGIN
    INSERT INTO model_security_epochs VALUES(NEW.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM model_checks WHERE model_id=NEW.model_id;
  END;
  CREATE TRIGGER IF NOT EXISTS model_revision_update AFTER UPDATE OF revision ON model_revisions WHEN OLD.revision IS NOT NEW.revision BEGIN
    INSERT INTO model_security_epochs VALUES(NEW.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM model_checks WHERE model_id=NEW.model_id;
  END;
  CREATE TRIGGER IF NOT EXISTS model_revision_delete AFTER DELETE ON model_revisions BEGIN
    INSERT INTO model_security_epochs VALUES(OLD.model_id,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM model_checks WHERE model_id=OLD.model_id;
  END;
  CREATE TABLE IF NOT EXISTS usage_daily(user_id TEXT NOT NULL REFERENCES users(id), day TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id,day));
  CREATE TABLE IF NOT EXISTS user_quotas(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, daily_request_limit INTEGER NOT NULL CHECK(daily_request_limit BETWEEN 1 AND 10000));
  CREATE TABLE IF NOT EXISTS audit_logs(id INTEGER PRIMARY KEY, actor_id TEXT REFERENCES users(id), action TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS audit_logs_actor_id ON audit_logs(actor_id,id);
  CREATE TABLE IF NOT EXISTS auth_limits(bucket TEXT NOT NULL, subject TEXT NOT NULL, attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(bucket,subject));
  CREATE INDEX IF NOT EXISTS auth_limits_expiry ON auth_limits(expires_at);
  CREATE TABLE IF NOT EXISTS invitations(id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, created_by TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, used_at INTEGER);
  CREATE TABLE IF NOT EXISTS invitation_revocations(invitation_id TEXT PRIMARY KEY REFERENCES invitations(id), revoked_by TEXT NOT NULL REFERENCES users(id), revoked_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS connector_grants(connector_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, granted_by TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL, PRIMARY KEY(connector_id,user_id));
  CREATE TABLE IF NOT EXISTS connector_grant_epochs(connector_id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,epoch INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(connector_id,user_id));
  CREATE TABLE IF NOT EXISTS connector_operation_grants(connector_id TEXT NOT NULL,user_id TEXT NOT NULL,operation_id TEXT NOT NULL,granted_by TEXT NOT NULL REFERENCES users(id),created_at INTEGER NOT NULL,PRIMARY KEY(connector_id,user_id,operation_id),FOREIGN KEY(connector_id,user_id) REFERENCES connector_grants(connector_id,user_id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS connector_operation_epochs(connector_id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,operation_id TEXT NOT NULL,epoch INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(connector_id,user_id,operation_id));
  CREATE TABLE IF NOT EXISTS connector_operation_bindings(connector_id TEXT NOT NULL,user_id TEXT NOT NULL,operation_id TEXT NOT NULL,manifest_hash TEXT NOT NULL,PRIMARY KEY(connector_id,user_id,operation_id),FOREIGN KEY(connector_id,user_id,operation_id) REFERENCES connector_operation_grants(connector_id,user_id,operation_id) ON DELETE CASCADE);
  CREATE TRIGGER IF NOT EXISTS connector_operation_binding_insert AFTER INSERT ON connector_operation_bindings BEGIN
    INSERT INTO connector_operation_epochs VALUES(NEW.connector_id,NEW.user_id,NEW.operation_id,1) ON CONFLICT(connector_id,user_id,operation_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS connector_operation_binding_update AFTER UPDATE OF manifest_hash ON connector_operation_bindings WHEN OLD.manifest_hash IS NOT NEW.manifest_hash BEGIN
    INSERT INTO connector_operation_epochs VALUES(NEW.connector_id,NEW.user_id,NEW.operation_id,1) ON CONFLICT(connector_id,user_id,operation_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS connector_operation_binding_delete AFTER DELETE ON connector_operation_bindings BEGIN
    INSERT INTO connector_operation_epochs VALUES(OLD.connector_id,OLD.user_id,OLD.operation_id,1) ON CONFLICT(connector_id,user_id,operation_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS connector_operation_grant_insert AFTER INSERT ON connector_operation_grants BEGIN
    INSERT INTO connector_operation_epochs VALUES(NEW.connector_id,NEW.user_id,NEW.operation_id,1) ON CONFLICT(connector_id,user_id,operation_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS connector_operation_grant_delete AFTER DELETE ON connector_operation_grants BEGIN
    INSERT INTO connector_operation_epochs VALUES(OLD.connector_id,OLD.user_id,OLD.operation_id,1) ON CONFLICT(connector_id,user_id,operation_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS mcp_connections(id TEXT PRIMARY KEY, name TEXT NOT NULL, endpoint TEXT NOT NULL, credential_ciphertext TEXT);
  CREATE TABLE IF NOT EXISTS mcp_connection_epochs(connection_id TEXT PRIMARY KEY,epoch INTEGER NOT NULL DEFAULT 0);
  CREATE TRIGGER IF NOT EXISTS mcp_connection_epoch_insert AFTER INSERT ON mcp_connections BEGIN
    INSERT INTO mcp_connection_epochs VALUES(NEW.id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_connection_epoch_delete AFTER DELETE ON mcp_connections BEGIN
    INSERT INTO mcp_connection_epochs VALUES(OLD.id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_connection_epoch_update AFTER UPDATE OF endpoint,credential_ciphertext ON mcp_connections WHEN OLD.endpoint IS NOT NEW.endpoint OR OLD.credential_ciphertext IS NOT NEW.credential_ciphertext BEGIN
    INSERT INTO mcp_connection_epochs VALUES(NEW.id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS mcp_grants(connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, granted_by TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL, PRIMARY KEY(connection_id,user_id));
  CREATE TABLE IF NOT EXISTS mcp_grant_epochs(connection_id TEXT NOT NULL,user_id TEXT NOT NULL,epoch INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(connection_id,user_id));
  CREATE TRIGGER IF NOT EXISTS mcp_grant_epoch_insert AFTER INSERT ON mcp_grants BEGIN
    INSERT INTO mcp_grant_epochs VALUES(NEW.connection_id,NEW.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_grant_epoch_delete AFTER DELETE ON mcp_grants BEGIN
    INSERT INTO mcp_grant_epochs VALUES(OLD.connection_id,OLD.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_grant_epoch_update AFTER UPDATE ON mcp_grants BEGIN
    INSERT INTO mcp_grant_epochs VALUES(OLD.connection_id,OLD.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
    INSERT INTO mcp_grant_epochs VALUES(NEW.connection_id,NEW.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
  END;
  CREATE TABLE IF NOT EXISTS mcp_approvals(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,session_hash TEXT NOT NULL,connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,context_hash TEXT NOT NULL,expires_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS mcp_approvals_expiry ON mcp_approvals(expires_at);
  CREATE INDEX IF NOT EXISTS mcp_approvals_user ON mcp_approvals(user_id);
  CREATE INDEX IF NOT EXISTS mcp_approvals_session ON mcp_approvals(session_hash);
  CREATE INDEX IF NOT EXISTS mcp_approvals_connection_user ON mcp_approvals(connection_id,user_id);
  CREATE TRIGGER IF NOT EXISTS mcp_approval_session_delete AFTER DELETE ON sessions BEGIN
    DELETE FROM mcp_approvals WHERE session_hash=OLD.token_hash;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_approval_grant_delete AFTER DELETE ON mcp_grants BEGIN
    DELETE FROM mcp_approvals WHERE connection_id=OLD.connection_id AND user_id=OLD.user_id;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_approval_grant_update AFTER UPDATE ON mcp_grants BEGIN
    DELETE FROM mcp_approvals WHERE (connection_id=OLD.connection_id AND user_id=OLD.user_id) OR (connection_id=NEW.connection_id AND user_id=NEW.user_id);
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_approval_connection_update AFTER UPDATE OF endpoint,credential_ciphertext ON mcp_connections WHEN OLD.endpoint IS NOT NEW.endpoint OR OLD.credential_ciphertext IS NOT NEW.credential_ciphertext BEGIN
    DELETE FROM mcp_approvals WHERE connection_id=NEW.id;
  END;
  CREATE TABLE IF NOT EXISTS mcp_tool_restrictions(connection_id TEXT PRIMARY KEY REFERENCES mcp_connections(id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS mcp_tool_allowlist(connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,tool_name TEXT NOT NULL,PRIMARY KEY(connection_id,tool_name));
  CREATE TRIGGER IF NOT EXISTS mcp_policy_restriction_insert AFTER INSERT ON mcp_tool_restrictions BEGIN
    INSERT INTO mcp_connection_epochs VALUES(NEW.connection_id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE connection_id=NEW.connection_id;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_policy_restriction_delete AFTER DELETE ON mcp_tool_restrictions BEGIN
    INSERT INTO mcp_connection_epochs VALUES(OLD.connection_id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE connection_id=OLD.connection_id;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_policy_restriction_update AFTER UPDATE ON mcp_tool_restrictions BEGIN
    INSERT INTO mcp_connection_epochs VALUES(OLD.connection_id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
    INSERT INTO mcp_connection_epochs VALUES(NEW.connection_id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE connection_id IN (OLD.connection_id,NEW.connection_id);
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_policy_allow_insert AFTER INSERT ON mcp_tool_allowlist BEGIN
    INSERT INTO mcp_connection_epochs VALUES(NEW.connection_id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE connection_id=NEW.connection_id;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_policy_allow_delete AFTER DELETE ON mcp_tool_allowlist BEGIN
    INSERT INTO mcp_connection_epochs VALUES(OLD.connection_id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE connection_id=OLD.connection_id;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_policy_allow_update AFTER UPDATE ON mcp_tool_allowlist BEGIN
    INSERT INTO mcp_connection_epochs VALUES(OLD.connection_id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
    INSERT INTO mcp_connection_epochs VALUES(NEW.connection_id,1) ON CONFLICT(connection_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE connection_id IN (OLD.connection_id,NEW.connection_id);
  END;
  CREATE TABLE IF NOT EXISTS mcp_user_tool_restrictions(connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,PRIMARY KEY(connection_id,user_id));
  CREATE TABLE IF NOT EXISTS mcp_user_tool_allowlist(connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,tool_name TEXT NOT NULL,PRIMARY KEY(connection_id,user_id,tool_name));
  CREATE TRIGGER IF NOT EXISTS mcp_user_policy_restriction_insert AFTER INSERT ON mcp_user_tool_restrictions BEGIN
    INSERT INTO mcp_grant_epochs VALUES(NEW.connection_id,NEW.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE connection_id=NEW.connection_id AND user_id=NEW.user_id;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_user_policy_restriction_delete AFTER DELETE ON mcp_user_tool_restrictions BEGIN
    INSERT INTO mcp_grant_epochs VALUES(OLD.connection_id,OLD.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE connection_id=OLD.connection_id AND user_id=OLD.user_id;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_user_policy_restriction_update AFTER UPDATE ON mcp_user_tool_restrictions BEGIN
    INSERT INTO mcp_grant_epochs VALUES(OLD.connection_id,OLD.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
    INSERT INTO mcp_grant_epochs VALUES(NEW.connection_id,NEW.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE (connection_id=OLD.connection_id AND user_id=OLD.user_id) OR (connection_id=NEW.connection_id AND user_id=NEW.user_id);
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_user_policy_allow_insert AFTER INSERT ON mcp_user_tool_allowlist BEGIN
    INSERT INTO mcp_grant_epochs VALUES(NEW.connection_id,NEW.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE connection_id=NEW.connection_id AND user_id=NEW.user_id;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_user_policy_allow_delete AFTER DELETE ON mcp_user_tool_allowlist BEGIN
    INSERT INTO mcp_grant_epochs VALUES(OLD.connection_id,OLD.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE connection_id=OLD.connection_id AND user_id=OLD.user_id;
  END;
  CREATE TRIGGER IF NOT EXISTS mcp_user_policy_allow_update AFTER UPDATE ON mcp_user_tool_allowlist BEGIN
    INSERT INTO mcp_grant_epochs VALUES(OLD.connection_id,OLD.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
    INSERT INTO mcp_grant_epochs VALUES(NEW.connection_id,NEW.user_id,1) ON CONFLICT(connection_id,user_id) DO UPDATE SET epoch=epoch+1;
    DELETE FROM mcp_approvals WHERE (connection_id=OLD.connection_id AND user_id=OLD.user_id) OR (connection_id=NEW.connection_id AND user_id=NEW.user_id);
  END;
  CREATE TABLE IF NOT EXISTS mcp_usage(user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, day TEXT NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY(user_id,day));
  CREATE TABLE IF NOT EXISTS mcp_leases(id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
  INSERT OR IGNORE INTO schema_migrations VALUES(1);
  INSERT OR IGNORE INTO schema_migrations VALUES(2);
  INSERT OR IGNORE INTO schema_migrations VALUES(3);
  INSERT OR IGNORE INTO schema_migrations VALUES(4);
  INSERT OR IGNORE INTO schema_migrations VALUES(5);
  INSERT OR IGNORE INTO schema_migrations VALUES(6);
  INSERT OR IGNORE INTO schema_migrations VALUES(7);
  INSERT OR IGNORE INTO schema_migrations VALUES(8);
  INSERT OR IGNORE INTO schema_migrations VALUES(9);
  INSERT OR IGNORE INTO schema_migrations VALUES(10);
  INSERT OR IGNORE INTO schema_migrations VALUES(11);
  INSERT OR IGNORE INTO schema_migrations VALUES(12);
  INSERT OR IGNORE INTO schema_migrations VALUES(13);
  INSERT OR IGNORE INTO schema_migrations VALUES(14);
  INSERT OR IGNORE INTO schema_migrations VALUES(15);
  INSERT OR IGNORE INTO schema_migrations VALUES(16);
  INSERT OR IGNORE INTO schema_migrations VALUES(17);
  INSERT OR IGNORE INTO schema_migrations VALUES(18);
  INSERT OR IGNORE INTO schema_migrations VALUES(19);
  INSERT OR IGNORE INTO schema_migrations VALUES(20);
  INSERT OR IGNORE INTO schema_migrations VALUES(21);
  INSERT OR IGNORE INTO schema_migrations VALUES(22);
  INSERT OR IGNORE INTO schema_migrations VALUES(23);
  INSERT OR IGNORE INTO schema_migrations VALUES(24);
  INSERT OR IGNORE INTO schema_migrations VALUES(25);
  INSERT OR IGNORE INTO schema_migrations VALUES(26);
  INSERT OR IGNORE INTO schema_migrations VALUES(27);
  INSERT OR IGNORE INTO schema_migrations VALUES(28);
  INSERT OR IGNORE INTO schema_migrations VALUES(29);
  INSERT OR IGNORE INTO schema_migrations VALUES(30);
  INSERT OR IGNORE INTO schema_migrations VALUES(31);
  INSERT OR IGNORE INTO schema_migrations VALUES(32);
  INSERT OR IGNORE INTO schema_migrations VALUES(33);
  INSERT OR IGNORE INTO schema_migrations VALUES(34);
  INSERT OR IGNORE INTO schema_migrations VALUES(35);
  INSERT OR IGNORE INTO schema_migrations VALUES(36);
  INSERT OR IGNORE INTO schema_migrations VALUES(37);
  INSERT OR IGNORE INTO schema_migrations VALUES(38);
  COMMIT;`);
  return db;
  }catch(error){try{db.exec('ROLLBACK');}catch{}db.close();throw error;}
}
