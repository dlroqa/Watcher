import {randomUUID} from 'node:crypto';

// Shared SQLite limits local inference across gateway instances. The lease
// exceeds the transport deadline, and expires after a process crash.
export function acquireLocalLease(db,now=Date.now()){
  db.exec('BEGIN IMMEDIATE');
  try{
    db.prepare('DELETE FROM local_inference_leases WHERE expires_at<=?').run(now);
    if(db.prepare('SELECT count(*) AS count FROM local_inference_leases').get().count>=2){db.exec('COMMIT');return null;}
    const id=randomUUID();db.prepare('INSERT INTO local_inference_leases(id,expires_at) VALUES(?,?)').run(id,now+150000);db.exec('COMMIT');return id;
  }catch(error){db.exec('ROLLBACK');throw error;}
}
export function releaseLocalLease(db,id){db.prepare('DELETE FROM local_inference_leases WHERE id=?').run(id);}
