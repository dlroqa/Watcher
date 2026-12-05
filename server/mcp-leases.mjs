import {randomUUID} from 'node:crypto';

// A process crash must not reserve a slot forever. Leases last longer than the
// 20-second operation deadline plus the 2-second session-cleanup deadline.
export function acquireMcpLease(db,now=Date.now()){
  db.exec('BEGIN IMMEDIATE');
  try{
    db.prepare('DELETE FROM mcp_leases WHERE expires_at<=?').run(now);
    if(db.prepare('SELECT count(*) AS count FROM mcp_leases').get().count>=2){db.exec('COMMIT');return null;}
    const id=randomUUID();db.prepare('INSERT INTO mcp_leases(id,expires_at) VALUES(?,?)').run(id,now+30000);
    db.exec('COMMIT');return id;
  }catch(error){db.exec('ROLLBACK');throw error;}
}
export function releaseMcpLease(db,id){db.prepare('DELETE FROM mcp_leases WHERE id=?').run(id);}
