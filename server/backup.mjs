import {DatabaseSync} from 'node:sqlite';
import {openSync,closeSync,existsSync,readSync,writeSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

function verify(path){
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    const result=db.prepare('PRAGMA integrity_check').all();
    if(result.length!==1||result[0].integrity_check!=='ok') throw new Error('Database integrity check failed');
    const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('schema_migrations','users','providers')").all();
    if(tables.length!==3) throw new Error('Not a Watcher database');
  } finally {db.close();}
}
export function backupDatabase(source,destination){
  source=resolve(source);destination=resolve(destination);
  if(!existsSync(source)) throw new Error('Source database does not exist');
  const db=new DatabaseSync(source,{readOnly:true});
  try {
    // Reserve a private output file; VACUUM INTO accepts an existing empty file.
    closeSync(openSync(destination,'wx',0o600));
    db.prepare('VACUUM INTO ?').run(destination);
    verify(destination);
  } finally {db.close();}
}
export function restoreDatabase(source,destination){
  source=resolve(source);destination=resolve(destination);
  if(!existsSync(source)) throw new Error('Backup does not exist');
  if(existsSync(source+'-wal')||existsSync(source+'-journal')) throw new Error('Backup must be a standalone snapshot without journal files');
  if(existsSync(destination+'-wal')||existsSync(destination+'-shm')||existsSync(destination+'-journal')) throw new Error('Destination has SQLite sidecar files');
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
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const [operation,source,destination]=process.argv.slice(2);
  if(!['backup','restore'].includes(operation)||!source||!destination||process.argv.length!==5){console.error('Usage: node server/backup.mjs backup|restore SOURCE DESTINATION');process.exitCode=1;}
  else {try{(operation==='backup'?backupDatabase:restoreDatabase)(source,destination);console.log(`${operation} completed: ${resolve(destination)}`);}catch(error){console.error(`${operation} failed: ${error.message}. Existing files are never overwritten; inspect any newly created destination before retrying.`);process.exitCode=1;}}
}
