import {DatabaseSync} from 'node:sqlite';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {encryptCredential,decryptCredential,parseSecretKey} from './secrets.mjs';
import {assertSupportedSchema} from './database.mjs';

export function rotateProviderKey(db,oldKey,newKey){
  const oldBytes=parseSecretKey(oldKey),newBytes=parseSecretKey(newKey);
  if(oldBytes.equals(newBytes))throw new Error('New key must differ from old key');
  db.exec('BEGIN IMMEDIATE');
  try {
    assertSupportedSchema(db);
    const hasLocal=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_providers'").get();
    const providers=db.prepare(hasLocal?"SELECT p.id,p.credential_ciphertext FROM providers p LEFT JOIN local_providers l ON l.provider_id=p.id WHERE l.provider_id IS NULL AND p.credential_ciphertext<>''":"SELECT id,credential_ciphertext FROM providers WHERE credential_ciphertext<>''").all();
    const update=db.prepare('UPDATE providers SET credential_ciphertext=? WHERE id=?');
    for(const provider of providers){
      const plaintext=decryptCredential(provider.credential_ciphertext,provider.id,oldKey);
      update.run(encryptCredential(plaintext,provider.id,newKey),provider.id);
    }
    // Older databases may not yet have the MCP table when rotated offline.
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcp_connections'").get()){
      const connections=db.prepare('SELECT id,credential_ciphertext FROM mcp_connections WHERE credential_ciphertext IS NOT NULL').all();
      const updateConnection=db.prepare('UPDATE mcp_connections SET credential_ciphertext=? WHERE id=?');
      for(const connection of connections){
        const context=`mcp:${connection.id}`;
        updateConnection.run(encryptCredential(decryptCredential(connection.credential_ciphertext,context,oldKey),context,newKey),connection.id);
      }
    }
    db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(NULL,?,?)').run('provider.key_rotation',Date.now());
    db.exec('COMMIT');return providers.length;
  } catch(error){db.exec('ROLLBACK');throw error;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const path=process.argv[2];
  if(!path||process.argv.length!==3||!existsSync(path)){console.error('Usage: node server/rotate-key.mjs EXISTING_DATABASE');process.exitCode=1;}
  else {
    let db;
    try {
      if(!process.env.WATCHER_OLD_SECRET_KEY||!process.env.WATCHER_NEW_SECRET_KEY)throw new Error('Set WATCHER_OLD_SECRET_KEY and WATCHER_NEW_SECRET_KEY');
      db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000');
      const count=rotateProviderKey(db,process.env.WATCHER_OLD_SECRET_KEY,process.env.WATCHER_NEW_SECRET_KEY);
      console.log(`Rotated credentials for ${count} provider(s) and all configured MCP connections. Configure WATCHER_SECRET_KEY to the new key before restarting.`);
    } catch {console.error('Rotation failed; the database transaction was rolled back. Check both keys and the database, then retry.');process.exitCode=1;}
    finally {db?.close();}
  }
}
