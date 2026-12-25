import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';

export function parseSecretKey(value) {
  if(typeof value!=='string'||!/^[a-fA-F0-9]{64}$/.test(value)) throw new Error('Secret key must be 32 bytes encoded as 64 hexadecimal characters');
  return Buffer.from(value,'hex');
}
export function encryptCredential(secret,providerId,key=process.env.WATCHER_SECRET_KEY) {
  const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',parseSecretKey(key),iv);
  cipher.setAAD(Buffer.from(providerId));
  const encrypted=Buffer.concat([cipher.update(secret,'utf8'),cipher.final()]);
  return ['v1',iv.toString('hex'),cipher.getAuthTag().toString('hex'),encrypted.toString('hex')].join(':');
}
export function decryptCredential(value,providerId,key=process.env.WATCHER_SECRET_KEY) {
  const [version,iv,tag,data,...extra]=value.split(':');
  if(version!=='v1'||extra.length||!/^[a-f0-9]{24}$/.test(iv||'')||!/^[a-f0-9]{32}$/.test(tag||'')||! /^(?:[a-f0-9]{2})+$/.test(data||'')) throw new Error('Invalid credential ciphertext');
  const decipher=createDecipheriv('aes-256-gcm',parseSecretKey(key),Buffer.from(iv,'hex'));
  decipher.setAAD(Buffer.from(providerId)); decipher.setAuthTag(Buffer.from(tag,'hex'));
  return Buffer.concat([decipher.update(Buffer.from(data,'hex')),decipher.final()]).toString('utf8');
}
