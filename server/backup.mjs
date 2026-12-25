import {DatabaseSync} from 'node:sqlite';
import {openSync,closeSync,existsSync,lstatSync,readSync,writeSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {assertSupportedSchema,CURRENT_SCHEMA_VERSION} from './database.mjs';

function entryExists(path){try{lstatSync(path);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
function checkDestinationSidecars(path){if(['-wal','-shm','-journal'].some(suffix=>entryExists(path+suffix)))throw new Error('Destination has SQLite sidecar files');}

function verify(path){
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    const result=db.prepare('PRAGMA integrity_check').all();
    if(result.length!==1||result[0].integrity_check!=='ok') throw new Error('Database integrity check failed');
    const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('schema_migrations','users','providers')").all();
    if(tables.length!==3) throw new Error('Not a Watcher database');
    // integrity_check alone does not report orphaned foreign-key references.
    if(db.prepare('PRAGMA foreign_key_check').get())throw new Error('Database foreign-key check failed');
  } finally {db.close();}
}
export function backupDatabase(source,destination){
  source=resolve(source);destination=resolve(destination);
  if(!existsSync(source)) throw new Error('Source database does not exist');
  checkDestinationSidecars(destination);
  const db=new DatabaseSync(source,{readOnly:true});
  try {
    // Reserve a private output file; VACUUM INTO accepts an existing empty file.
    closeSync(openSync(destination,'wx',0o600));
    db.prepare('VACUUM INTO ?').run(destination);
    verify(destination);
  } finally {db.close();}
}
export function restoreDatabase(source,destination,{invalidateAccess=false}={}){
  if(typeof invalidateAccess!=='boolean')throw new Error('Invalid restore option');
  source=resolve(source);destination=resolve(destination);
  if(!existsSync(source)) throw new Error('Backup does not exist');
  if(entryExists(source+'-wal')||entryExists(source+'-journal')) throw new Error('Backup must be a standalone snapshot without journal files');
  checkDestinationSidecars(destination);
  verify(source);
  // Create privately before writing any sensitive bytes, regardless of source mode or umask.
  const input=openSync(source,'r');let output;
  try{
    output=openSync(destination,'wx',0o600);
    const buffer=Buffer.allocUnsafe(65536);let read;
    while((read=readSync(input,buffer,0,buffer.length,null))>0){
      let offset=0;while(offset<read){const written=writeSync(output,buffer,offset,read-offset);if(!written)throw new Error('Restore write failed');offset+=written;}
    }
  }finally{if(output!==undefined)closeSync(output);closeSync(input);}
  verify(destination);
  if(invalidateAccess){
    const db=new DatabaseSync(destination);
    try{
      assertSupportedSchema(db);
      const version=db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version;
      const hasInvitations=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='invitations'").get();
      const hasApprovals=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcp_approvals'").get();
      if(version===CURRENT_SCHEMA_VERSION&&!hasInvitations)throw new Error('Invitation table is missing');
      if(version>=23&&!hasApprovals)throw new Error('MCP approval table is missing');
      db.exec('BEGIN IMMEDIATE');
      try{if(hasApprovals)db.exec('DELETE FROM mcp_approvals');db.exec('DELETE FROM sessions');if(hasInvitations)db.exec('UPDATE invitations SET expires_at=0 WHERE used_at IS NULL');db.exec('COMMIT');}
      catch(error){db.exec('ROLLBACK');throw error;}
    }finally{db.close();}
    verify(destination);
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const [operation,source,destination,option]=process.argv.slice(2);
  if(!['backup','restore'].includes(operation)||!source||!destination||(option!==undefined&&(operation!=='restore'||option!=='--invalidate-access'))||process.argv.length>6){console.error('Usage: node server/backup.mjs backup SOURCE DESTINATION | restore SOURCE DESTINATION [--invalidate-access]');process.exitCode=1;}
  else {try{if(operation==='backup')backupDatabase(source,destination);else restoreDatabase(source,destination,{invalidateAccess:option==='--invalidate-access'});console.log(`${operation} completed: ${resolve(destination)}`);}catch(error){console.error(`${operation} failed: ${error.message}. Existing files are never overwritten; inspect any newly created destination before retrying.`);process.exitCode=1;}}
}
