import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../server/database.mjs';
import {buildApp} from '../server/index.mjs';

const attempt=(app,remoteAddress,forwarded)=>app.inject({method:'POST',url:'/api/auth/login',remoteAddress,headers:{'x-watcher-request':'1','x-forwarded-for':forwarded},payload:{username:123,password:'wrong'}});
test('forwarded addresses are ignored unless the immediate peer is explicitly trusted',async()=>{
  let db=openDatabase(':memory:'),app=buildApp(db);
  try {
    for(let i=0;i<10;i++)assert.equal((await attempt(app,'192.0.2.10',`198.51.100.${i+1}`)).statusCode,400);
    assert.equal((await attempt(app,'192.0.2.10','198.51.100.99')).statusCode,429);
  } finally {await app.close();}
  db=openDatabase(':memory:');app=buildApp(db,{trustedProxyIp:'192.0.2.20'});
  try {
    for(let i=0;i<10;i++)assert.equal((await attempt(app,'192.0.2.20','198.51.100.1')).statusCode,400);
    assert.equal((await attempt(app,'192.0.2.20','198.51.100.1')).statusCode,429);
    assert.equal((await attempt(app,'192.0.2.20','198.51.100.2')).statusCode,400);
    for(let i=0;i<10;i++)assert.equal((await attempt(app,'192.0.2.30',`203.0.113.${i+1}`)).statusCode,400);
    assert.equal((await attempt(app,'192.0.2.30','203.0.113.20')).statusCode,429);
  } finally {await app.close();}
});
test('proxy configuration rejects broad or invalid addresses',()=>{
  for(const value of ['0.0.0.0/0','true','0.0.0.0','::','0:0:0:0:0:0:0:0','192.0.2.0/24']){
    const db=openDatabase(':memory:');try{assert.throws(()=>buildApp(db,{trustedProxyIp:value}),/single concrete IP/);}finally{db.close();}
  }
});
