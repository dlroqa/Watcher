import test from 'node:test';import assert from 'node:assert/strict';import {openDatabase} from '../server/database.mjs';
import {mkdtempSync,rmSync,statSync,chmodSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
test('schema initializes and enforces roles',()=>{const db=openDatabase(':memory:');try{assert.equal(db.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,11);assert.throws(()=>db.prepare('INSERT INTO users(id,username,password_hash,role) VALUES(?,?,?,?)').run('a','a','test','invalid'));}finally{db.close();}});
test('sessions cannot reference missing users',()=>{const db=openDatabase(':memory:');try{assert.throws(()=>db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('hash','missing',1));}finally{db.close();}});
test('new database files are private while existing modes are preserved',()=>{
 const dir=mkdtempSync(join(tmpdir(),'watcher-permissions-')),path=join(dir,'watcher.sqlite');
 try {let db=openDatabase(path);db.close();assert.equal(statSync(path).mode&0o777,0o600);chmodSync(path,0o640);db=openDatabase(path);db.close();assert.equal(statSync(path).mode&0o777,0o640);} finally {rmSync(dir,{recursive:true,force:true});}
});
