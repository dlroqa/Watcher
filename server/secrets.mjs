import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';

function keyFromEnvironment() {
  const value=process.env.WATCHER_SECRET_KEY;
  if(!value||!/^[a-fA-F0-9]{64}$/.test(value)) throw new Error('WATCHER_SECRET_KEY must be 32 bytes encoded as 64 hexadecimal characters');
  return Buffer.from(value,'hex');
}
export function encryptCredential(secret,providerId) {
  const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',keyFromEnvironment(),iv);
  cipher.setAAD(Buffer.from(providerId));
  const encrypted=Buffer.concat([cipher.update(secret,'utf8'),cipher.final()]);
  return ['v1',iv.toString('hex'),cipher.getAuthTag().toString('hex'),encrypted.toString('hex')].join(':');
}
export function decryptCredential(value,providerId) {
  const [version,iv,tag,data,...extra]=value.split(':');
  if(version!=='v1'||extra.length||!/^[a-f0-9]{24}$/.test(iv||'')||!/^[a-f0-9]{32}$/.test(tag||'')||! /^(?:[a-f0-9]{2})+$/.test(data||'')) throw new Error('Invalid credential ciphertext');
  const decipher=createDecipheriv('aes-256-gcm',keyFromEnvironment(),Buffer.from(iv,'hex'));
  decipher.setAAD(Buffer.from(providerId)); decipher.setAuthTag(Buffer.from(tag,'hex'));
  return Buffer.concat([decipher.update(Buffer.from(data,'hex')),decipher.final()]).toString('utf8');
}
