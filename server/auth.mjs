import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import argon2 from 'argon2';
const scrypt=promisify(scryptCb);
export function validNewPassword(password){return typeof password==='string'&&password.length>=12&&password.length<=256&&password.isWellFormed();}
export async function hashPassword(password){
 if(!validNewPassword(password)) throw new Error('Password must be valid Unicode and 12–256 UTF-16 code units');
 return argon2.hash(password,{type:argon2.argon2id,memoryCost:19456,timeCost:2,parallelism:1});
}
export async function verifyPassword(password,stored){
 if(typeof password!=='string'||password.length>256||typeof stored!=='string')return false;
 if(stored.startsWith('$argon2id$')) {try{return await argon2.verify(stored,password);}catch{return false;}}
 const [kind,salt,hash]=stored.split(':');
 if(kind!=='scrypt'||! /^[a-f0-9]{32}$/.test(salt)||! /^[a-f0-9]{128}$/.test(hash))return false;
 const key=await scrypt(password,Buffer.from(salt,'hex'),64,{N:32768,r:8,p:1,maxmem:64*1024*1024});
 return timingSafeEqual(key,Buffer.from(hash,'hex'));
}
const digest=t=>createHash('sha256').update(t).digest('hex');
export function issueSession(db,userId,now=Date.now()){
 const token=randomBytes(32).toString('hex');
 db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
 db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(digest(token),userId,now+86400000);
 return token;
}
export function sessionUser(db,token,now=Date.now()){
 if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token))return null;
 return db.prepare('SELECT u.id,u.username,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.suspended=0').get(digest(token),now)||null;
}
export function revokeSession(db,token){if(typeof token==='string')db.prepare('DELETE FROM sessions WHERE token_hash=?').run(digest(token));}
export async function createUser(db,username,password,role='user'){
 if(typeof username!=='string'||! /^[a-zA-Z0-9_.-]{3,64}$/.test(username)||!['admin','user'].includes(role))throw new Error('Invalid account');
 const id=randomUUID(), hash=await hashPassword(password);
 db.prepare('INSERT INTO users(id,username,password_hash,role) VALUES(?,?,?,?)').run(id,username.toLowerCase(),hash,role);
 return {id,username:username.toLowerCase(),role};
}
