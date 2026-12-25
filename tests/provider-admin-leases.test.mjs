import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../server/database.mjs';
import {acquireProviderAdminLease,releaseProviderAdminLease} from '../server/provider-admin-leases.mjs';

test('cloud administration leases are shared across instances and recover after expiry',()=>{
  const dir=mkdtempSync(join(tmpdir(),'watcher-provider-leases-')),path=join(dir,'watcher.sqlite');
  let first,second;
  try{
    first=openDatabase(path);second=openDatabase(path);
    const a=acquireProviderAdminLease(first,1000),b=acquireProviderAdminLease(second,1000);
    assert.ok(a&&b);assert.equal(acquireProviderAdminLease(first,1000),null);
    releaseProviderAdminLease(second,a);const c=acquireProviderAdminLease(first,1000);assert.ok(c);
    assert.equal(acquireProviderAdminLease(second,1000),null);
    const recovered=acquireProviderAdminLease(second,151001);assert.ok(recovered);
    assert.equal(second.prepare('SELECT count(*) AS n FROM provider_admin_leases').get().n,1);
  }finally{first?.close();second?.close();rmSync(dir,{recursive:true,force:true});}
});
