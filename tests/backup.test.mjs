import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {backupDatabase,restoreDatabase} from '../server/backup.mjs';

test('backup captures committed WAL data and restore refuses to overwrite',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-backup-'));
  const source=join(dir,'live.sqlite'),snapshot=join(dir,'snapshot.sqlite'),restored=join(dir,'restored.sqlite');
  const db=openDatabase(source);
  try {
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('test','committed');
    backupDatabase(source,snapshot);
    assert.equal(statSync(snapshot).mode&0o777,0o600);
    assert.throws(()=>backupDatabase(source,snapshot));
    restoreDatabase(snapshot,restored);
    const restoredDb=openDatabase(restored);
    try {assert.equal(restoredDb.prepare('SELECT value FROM settings WHERE key=?').get('test').value,'committed');} finally {restoredDb.close();}
    assert.throws(()=>restoreDatabase(snapshot,restored));
    const invalid=join(dir,'invalid.sqlite');writeFileSync(invalid,'not sqlite');
    assert.throws(()=>restoreDatabase(invalid,join(dir,'bad-output.sqlite')));
    assert.equal(readFileSync(invalid,'utf8'),'not sqlite');
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
