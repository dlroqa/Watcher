import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {consumeAuthAttempt} from '../server/rate-limit.mjs';

test('authentication limits are shared across connections and expire',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-limit-'));
  const first=openDatabase(join(dir,'test.sqlite')),second=openDatabase(join(dir,'test.sqlite'));
  try {
    for(let i=0;i<10;i++)assert.equal(consumeAuthAttempt(i%2?first:second,'login','192.0.2.1',1000),0);
    assert.equal(consumeAuthAttempt(second,'login','192.0.2.1',2000),59);
    assert.equal(consumeAuthAttempt(second,'login','192.0.2.2',2000),0);
    assert.equal(consumeAuthAttempt(first,'password','account-id',2000),0);
    assert.equal(consumeAuthAttempt(first,'login','192.0.2.1',61000),0);
  } finally {first.close();second.close();rmSync(dir,{recursive:true,force:true});}
});
