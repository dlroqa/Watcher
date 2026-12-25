import {createInterface} from 'node:readline/promises';
import {stdin,stdout} from 'node:process';
import {openDatabase} from './database.mjs';
import {hashPassword} from './auth.mjs';
import {randomUUID} from 'node:crypto';
import {Writable} from 'node:stream';

const db=openDatabase(process.env.WATCHER_DB_PATH||'./data/watcher.sqlite');
let muted=false;
const output=new Writable({write(chunk,encoding,callback){if(!muted) stdout.write(chunk,encoding); callback();}});
const input=createInterface({input:stdin,output,terminal:true});
try {
  if(db.prepare('SELECT count(*) AS count FROM users').get().count) throw new Error('Bootstrap requires an empty user database');
  const username=await input.question('Administrator username: ');
  if(!stdin.isTTY) throw new Error('An interactive terminal is required');
  stdout.write('Administrator password (input hidden): ');
  muted=true;
  const password=await input.question('');
  muted=false; stdout.write('\n');
  // Recheck inside a write transaction so two bootstrap processes cannot both succeed.
  if(!/^[a-zA-Z0-9_.-]{3,64}$/.test(username)) throw new Error('Invalid username');
  const hash=await hashPassword(password);
  db.exec('BEGIN IMMEDIATE');
  try {
    if(db.prepare('SELECT count(*) AS count FROM users').get().count) throw new Error('Bootstrap requires an empty user database');
    db.prepare('INSERT INTO users(id,username,password_hash,role) VALUES(?,?,?,?)').run(randomUUID(),username.toLowerCase(),hash,'admin');
    db.exec('COMMIT');
  } catch(error){db.exec('ROLLBACK');throw error;}
  stdout.write('Administrator created.\n');
} finally {input.close(); db.close();}
