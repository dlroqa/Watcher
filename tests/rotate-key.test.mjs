import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {openDatabase} from '../server/database.mjs';
import {encryptCredential,decryptCredential} from '../server/secrets.mjs';
import {rotateProviderKey} from '../server/rotate-key.mjs';

test('key rotation updates all credentials atomically and rejects wrong keys',()=>{
  const db=openDatabase(':memory:'),oldKey=randomBytes(32).toString('hex'),newKey=randomBytes(32).toString('hex'),wrongKey=randomBytes(32).toString('hex');
  try {
    const insert=db.prepare('INSERT INTO providers(id,name,endpoint,credential_ciphertext) VALUES(?,?,?,?)');
    insert.run('a','A','https://example.com',encryptCredential('key-a','a',oldKey));
    insert.run('b','B','https://example.com',encryptCredential('key-b','b',wrongKey));
    const before=db.prepare('SELECT credential_ciphertext FROM providers ORDER BY id').all();
    assert.throws(()=>rotateProviderKey(db,oldKey,newKey));
    assert.deepEqual(db.prepare('SELECT credential_ciphertext FROM providers ORDER BY id').all(),before);
    db.prepare('UPDATE providers SET credential_ciphertext=? WHERE id=?').run(encryptCredential('key-b','b',oldKey),'b');
    assert.throws(()=>rotateProviderKey(db,oldKey,oldKey));
    assert.equal(rotateProviderKey(db,oldKey,newKey),2);
    const rows=db.prepare('SELECT id,credential_ciphertext FROM providers ORDER BY id').all();
    assert.deepEqual(rows.map(row=>decryptCredential(row.credential_ciphertext,row.id,newKey)),['key-a','key-b']);
    assert.throws(()=>decryptCredential(rows[0].credential_ciphertext,'a',oldKey));
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='provider.key_rotation'").get().n,1);
  } finally {db.close();}
});

test('key rotation refuses a newer schema before changing any credentials',()=>{
  const db=openDatabase(':memory:'),oldKey=randomBytes(32).toString('hex'),newKey=randomBytes(32).toString('hex');
  try{
    const ciphertext=encryptCredential('secret','provider',oldKey);
    db.prepare('INSERT INTO providers(id,name,endpoint,credential_ciphertext) VALUES(?,?,?,?)').run('provider','Provider','https://example.com',ciphertext);
    db.prepare('INSERT INTO schema_migrations VALUES(?)').run(999);
    assert.throws(()=>rotateProviderKey(db,oldKey,newKey),/not supported by this version/);
    assert.equal(db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get('provider').credential_ciphertext,ciphertext);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='provider.key_rotation'").get().n,0);
  }finally{db.close();}
});

test('key rotation skips credential-free local and HTTPS providers',()=>{
  const db=openDatabase(':memory:'),oldKey=randomBytes(32).toString('hex'),newKey=randomBytes(32).toString('hex');
  try{
    db.prepare('INSERT INTO providers(id,name,endpoint,credential_ciphertext) VALUES(?,?,?,?)').run('local','Local','local-socket','');
    db.prepare('INSERT INTO local_providers(provider_id) VALUES(?)').run('local');
    db.prepare('INSERT INTO providers(id,name,endpoint,credential_ciphertext) VALUES(?,?,?,?)').run('cloud','Cloud','https://example.com',encryptCredential('cloud-secret','cloud',oldKey));
    db.prepare('INSERT INTO providers(id,name,endpoint,credential_ciphertext) VALUES(?,?,?,?)').run('anonymous','Anonymous','https://example.com','');
    assert.equal(rotateProviderKey(db,oldKey,newKey),1);
    assert.equal(db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get('local').credential_ciphertext,'');
    assert.equal(db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get('anonymous').credential_ciphertext,'');
    assert.equal(decryptCredential(db.prepare('SELECT credential_ciphertext FROM providers WHERE id=?').get('cloud').credential_ciphertext,'cloud',newKey),'cloud-secret');
  }finally{db.close();}
});
