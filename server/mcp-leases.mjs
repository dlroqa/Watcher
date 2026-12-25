import {randomUUID} from 'node:crypto';

// A process crash must not reserve a slot forever. Leases last longer than the
// 20-second operation deadline plus the 2-second session-cleanup deadline.
// Caller must hold a write transaction; this lets approval, quota and capacity
// commit together without reserving a slot for a rejected request.
export function acquireMcpLeaseInTransaction(db,now=Date.now()){
  db.prepare('DELETE FROM mcp_leases WHERE expires_at<=?').run(now);
  if(db.prepare('SELECT count(*) AS count FROM mcp_leases').get().count>=2)return null;
  const id=randomUUID();db.prepare('INSERT INTO mcp_leases(id,expires_at) VALUES(?,?)').run(id,now+30000);return id;
}
export function acquireMcpLease(db,now=Date.now()){
  db.exec('BEGIN IMMEDIATE');
  try{const id=acquireMcpLeaseInTransaction(db,now);db.exec('COMMIT');return id;}
  catch(error){db.exec('ROLLBACK');throw error;}
}
export function releaseMcpLease(db,id){db.prepare('DELETE FROM mcp_leases WHERE id=?').run(id);}
