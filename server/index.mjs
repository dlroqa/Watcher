import Fastify from 'fastify';
import {openDatabase} from './database.mjs';
import {issueSession, revokeSession, sessionUser, verifyPassword} from './auth.mjs';

const sessionCookie='watcher_session';
function cookies(header='') {
  return Object.fromEntries(header.split(';').map(value=>{
    const index=value.indexOf('=');
    return index<0?[]:[value.slice(0,index).trim(),value.slice(index+1).trim()];
  }).filter(([key])=>key));
}
function cookie(value,maxAge) {
  const secure=process.env.NODE_ENV==='production'?'; Secure':'';
  return `${sessionCookie}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}
export function buildApp(db=openDatabase(process.env.WATCHER_DB_PATH || './data/watcher.sqlite')) {
  const app=Fastify({logger:false,bodyLimit:1048576});
  app.get('/api/health',async()=>({status:'ok',stage:'pre-alpha',schema:db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version}));
  app.post('/api/auth/login',async(request,reply)=>{
    const {username,password}=request.body||{};
    if(typeof username!=='string'||typeof password!=='string') return reply.code(400).send({error:'Invalid credentials'});
    const user=db.prepare('SELECT id,username,password_hash,role,suspended FROM users WHERE username=?').get(username.toLowerCase());
    if(!user||user.suspended||!await verifyPassword(password,user.password_hash)) return reply.code(401).send({error:'Invalid credentials'});
    const token=issueSession(db,user.id);
    reply.header('set-cookie',cookie(token,86400));
    return {user:{id:user.id,username:user.username,role:user.role}};
  });
  app.get('/api/auth/me',async(request,reply)=>{
    const user=sessionUser(db,cookies(request.headers.cookie)[sessionCookie]);
    if(!user) return reply.code(401).send({error:'Authentication required'});
    return {user};
  });
  app.post('/api/auth/logout',async(request,reply)=>{
    revokeSession(db,cookies(request.headers.cookie)[sessionCookie]);
    reply.header('set-cookie',cookie('',0));
    return reply.code(204).send();
  });
  app.addHook('onClose',async()=>db.close());
  return app;
}

if(import.meta.url===new URL(process.argv[1],`file://${process.cwd()}/`).href) {
  const app=buildApp();
  await app.listen({host:process.env.HOST||'127.0.0.1',port:Number(process.env.PORT||3000)});
}
