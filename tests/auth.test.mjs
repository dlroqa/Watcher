import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {hashPassword,verifyPassword,createUser,issueSession,sessionUser,revokeSession} from '../server/auth.mjs';
test('password hash and verification',async()=>{const h=await hashPassword('test-password-long');assert.ok(h.startsWith('$argon2id$'));assert.ok(!h.includes('test-password-long'));assert.equal(await verifyPassword('test-password-long',h),true);assert.equal(await verifyPassword('wrong',h),false);assert.equal(await verifyPassword('wrong','$argon2id$bad'),false);});
test('new passwords require well-formed Unicode while valid Unicode remains usable',async()=>{
 for(const password of ['password-long-\ud800','password-long-\udfff'])await assert.rejects(hashPassword(password),/Unicode/);
 const valid='password-long-👩‍💻';const hash=await hashPassword(valid);assert.equal(await verifyPassword(valid,hash),true);
});
test('session isolation, expiry, suspension and revocation',async()=>{const db=openDatabase(':memory:');try{const a=await createUser(db,'alice','test-password-long'),b=await createUser(db,'bob','another-password-long');const t=issueSession(db,a.id,1000),u=issueSession(db,b.id,1000);assert.equal(sessionUser(db,t,1001).id,a.id);assert.equal(sessionUser(db,u,1001).id,b.id);assert.equal(sessionUser(db,t,86401001),null);db.prepare('UPDATE users SET suspended=1 WHERE id=?').run(a.id);assert.equal(sessionUser(db,t,1001),null);revokeSession(db,u);assert.equal(sessionUser(db,u,1001),null);}finally{db.close();}});
