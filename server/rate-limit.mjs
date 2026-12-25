import {createHash} from 'node:crypto';

// SQLite serializes writers, so separate processes sharing this database share limits.
export function consumeAuthAttempt(db,bucket,subject,now=Date.now()){
  const key=createHash('sha256').update(subject).digest('hex');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM auth_limits WHERE expires_at<=?').run(now);
    let row=db.prepare('SELECT attempts,expires_at FROM auth_limits WHERE bucket=? AND subject=?').get(bucket,key);
    if(!row){
      if(db.prepare('SELECT count(*) AS count FROM auth_limits').get().count>=10000){db.exec('COMMIT');return 60;}
      db.prepare('INSERT INTO auth_limits(bucket,subject,attempts,expires_at) VALUES(?,?,1,?)').run(bucket,key,now+60000);
      db.exec('COMMIT');return 0;
    }
    if(row.attempts>=10){db.exec('COMMIT');return Math.max(1,Math.ceil((row.expires_at-now)/1000));}
    db.prepare('UPDATE auth_limits SET attempts=attempts+1 WHERE bucket=? AND subject=?').run(bucket,key);
    db.exec('COMMIT');return 0;
  } catch(error){db.exec('ROLLBACK');throw error;}
}
