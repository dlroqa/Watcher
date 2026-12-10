import {randomUUID} from 'node:crypto';

// Independent shared capacity for cloud discovery and synthetic checks.
// Its expiry exceeds both operations' deadlines, including after a crash.
export function acquireProviderAdminLease(db,now=Date.now()){
  db.exec('BEGIN IMMEDIATE');
  try{
    db.prepare('DELETE FROM provider_admin_leases WHERE expires_at<=?').run(now);
    if(db.prepare('SELECT count(*) AS count FROM provider_admin_leases').get().count>=2){db.exec('COMMIT');return null;}
    const id=randomUUID();db.prepare('INSERT INTO provider_admin_leases(id,expires_at) VALUES(?,?)').run(id,now+150000);db.exec('COMMIT');return id;
  }catch(error){db.exec('ROLLBACK');throw error;}
}
export function releaseProviderAdminLease(db,id){db.prepare('DELETE FROM provider_admin_leases WHERE id=?').run(id);}
