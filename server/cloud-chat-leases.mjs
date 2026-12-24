import {randomUUID} from 'node:crypto';

// Shared separately from local inference and provider administration. The
// expiry exceeds the cloud transport deadline and recovers slots after crashes.
export const CLOUD_CHAT_CAPACITY=8;
export function acquireCloudChatLease(db,now=Date.now()){
  db.exec('BEGIN IMMEDIATE');
  try{
    db.prepare('DELETE FROM cloud_chat_leases WHERE expires_at<=?').run(now);
    if(db.prepare('SELECT count(*) AS count FROM cloud_chat_leases').get().count>=CLOUD_CHAT_CAPACITY){db.exec('COMMIT');return null;}
    const id=randomUUID();db.prepare('INSERT INTO cloud_chat_leases(id,expires_at) VALUES(?,?)').run(id,now+150000);db.exec('COMMIT');return id;
  }catch(error){db.exec('ROLLBACK');throw error;}
}
export function releaseCloudChatLease(db,id){db.prepare('DELETE FROM cloud_chat_leases WHERE id=?').run(id);}
