import Fastify from 'fastify';
import {openDatabase} from './database.mjs';
import {hashPassword, validNewPassword, issueSession, revokeSession, sessionUser, verifyPassword} from './auth.mjs';
import {encryptCredential,decryptCredential} from './secrets.mjs';
import {openProviderStream,openProviderModels} from './outbound.mjs';
import {createOpenAIProvider,createLocalProvider,formatChatRequest,validateProviderDetails as providerDetails,validateLocalDetails} from './openai-provider.mjs';
import {createLocalInferenceTransport,MAX_LOCAL_REQUEST_BYTES,maxLocalMessagesBytes} from './local-inference-transport.mjs';
import {acquireLocalLease,releaseLocalLease} from './local-inference-leases.mjs';
import {acquireProviderAdminLease,releaseProviderAdminLease} from './provider-admin-leases.mjs';
import {acquireCloudChatLease,releaseCloudChatLease} from './cloud-chat-leases.mjs';
import {providerErrorCode} from './provider-errors.mjs';
import {validModelId,validDiscoveryPath} from './model-discovery.mjs';
import {consumeAuthAttempt} from './rate-limit.mjs';
import {createConnectorCatalog,revokeConnectorGrant,revokeAllConnectorGrants,connectorOperationFingerprint} from './connectors.mjs';
import {createMcpClient} from './mcp-client.mjs';
import {createMcpTransport} from './mcp-transport.mjs';
import {validateMcpArguments,preflightMcpSchema} from './mcp-schema.mjs';
import {validHeaderCredential} from './header-credential.mjs';
import {acquireMcpLease,acquireMcpLeaseInTransaction,releaseMcpLease} from './mcp-leases.mjs';
import {Transform} from 'node:stream';
import {randomUUID,randomBytes,createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {isIP} from 'node:net';

const sessionCookie='watcher_session',MCP_DAILY_LIMIT=100;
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
function mcpReview(tool,token,connection){
  const description=typeof tool.description==='string'?tool.description:'';
  if(description.length>2000||Buffer.byteLength(JSON.stringify(tool.inputSchema))>16384||(tool.outputSchema!==undefined&&Buffer.byteLength(JSON.stringify(tool.outputSchema))>16384))throw new Error('MCP tool information exceeds review limits');
  const review={name:tool.name,description,inputSchema:tool.inputSchema,...(tool.outputSchema!==undefined?{outputSchema:tool.outputSchema}:{})};
  return {...review,reviewHash:createHmac('sha256',token).update(JSON.stringify([connection.id,connection.epoch,connection.connection_epoch,review])).digest('hex')};
}
function validMcpCall(body,withApproval){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['name','arguments','reviewHash',...(withApproval?['approval']:[])].includes(k))||typeof body.name!=='string'||!/^[A-Za-z0-9_.-]{1,128}$/.test(body.name)||typeof body.reviewHash!=='string'||!/^[a-f0-9]{64}$/.test(body.reviewHash)||!body.arguments||typeof body.arguments!=='object'||Array.isArray(body.arguments)||Buffer.byteLength(JSON.stringify(body.arguments))>16384)return false;
  return !withApproval||(typeof body.approval==='string'&&/^[a-f0-9]{64}$/.test(body.approval));
}
function approvalContext(ticket,token,connection,body){
  return createHmac('sha256',ticket).update(JSON.stringify([token,connection.id,connection.epoch,connection.connection_epoch,body.name,body.reviewHash,body.arguments])).digest('hex');
}
function cancelOnDisconnect(reply,controller){
  const onClose=()=>{if(!reply.raw.writableFinished)controller.abort();};
  reply.raw.once('close',onClose);
  return ()=>reply.raw.removeListener('close',onClose);
}
function watchMcpAccess(db,token,userId,connection,getConnection,controller){
  const timer=setInterval(()=>{
    try{
      const user=sessionUser(db,token),current=getConnection();
      if(user?.id===userId&&current&&current.endpoint===connection.endpoint&&current.credential_ciphertext===connection.credential_ciphertext&&current.epoch===connection.epoch&&current.connection_epoch===connection.connection_epoch)return;
    }catch{}
    controller.abort();
  },1000);
  timer.unref();
  return ()=>clearInterval(timer);
}
export function buildApp(db=openDatabase(process.env.WATCHER_DB_PATH || './data/watcher.sqlite'),{providerStream=openProviderStream,providerModels=openProviderModels,connectorRegistry=createConnectorCatalog(),mcpTransportFactory=createMcpTransport,passwordVerifier=verifyPassword,passwordHasher=hashPassword,trustedProxyIp=process.env.WATCHER_TRUSTED_PROXY_IP||'',localInferenceSocket=process.env.WATCHER_LOCAL_INFERENCE_SOCKET||'',enableLocalEmbeddings=process.env.WATCHER_ENABLE_LOCAL_EMBEDDINGS==='1'}={}) {
  const proxyFamily=isIP(trustedProxyIp);
  if(trustedProxyIp&&(!proxyFamily||trustedProxyIp==='0.0.0.0'||(proxyFamily===6&&new URL(`http://[${trustedProxyIp}]/`).hostname==='[::]')))throw new Error('WATCHER_TRUSTED_PROXY_IP must be a single concrete IP address');
  const trustProxy=trustedProxyIp?(address,hop)=>hop===0&&address===trustedProxyIp:false;
  const app=Fastify({logger:false,bodyLimit:1048576,trustProxy});
  const connectors=connectorRegistry;
  const inferenceProvider=createOpenAIProvider(providerStream,{discover:providerModels});
  const localTransport=localInferenceSocket?createLocalInferenceTransport({socketPath:localInferenceSocket}):null;
  const localProvider=localTransport?createLocalProvider(localTransport):null;
  let activeMcpChecks=0;
  const dummyHash=hashPassword(randomUUID());
  app.addHook('onRequest',async(request,reply)=>{
    if(!request.url.startsWith('/api/')||['GET','HEAD','OPTIONS'].includes(request.method))return;
    const origin=request.headers.origin,site=request.headers['sec-fetch-site'];
    if(site&&site!=='same-origin'&&site!=='none') return reply.code(403).send({error:'Cross-origin request denied'});
    if(origin){
      try {
        const parsed=new URL(origin);
        if(!['http:','https:'].includes(parsed.protocol)||parsed.origin!==origin||parsed.host.toLowerCase()!==(request.headers.host||'').toLowerCase()) throw new Error('Origin mismatch');
      } catch {return reply.code(403).send({error:'Cross-origin request denied'});}
    }
  });
  app.addHook('onSend',async(request,reply,payload)=>{
    reply.header('x-content-type-options','nosniff');
    reply.header('referrer-policy','no-referrer');
    reply.header('content-security-policy',"default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'");
    if(request.url.startsWith('/api/')) reply.header('cache-control','no-store');
    return payload;
  });
  app.get('/',async(_request,reply)=>{
    try {return reply.type('text/html; charset=utf-8').send(await readFile(new URL('../dist/index.html',import.meta.url)));}
    catch(error){if(error.code==='ENOENT') return reply.code(503).send({error:'Web interface has not been built'});throw error;}
  });
  app.get('/assets/:file',async(request,reply)=>{
    const file=request.params.file;
    if(!/^[\w-]+\.(?:js|css)$/.test(file)) return reply.code(404).send();
    try {return reply.type(file.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8').send(await readFile(fileURLToPath(new URL(`../dist/assets/${file}`,import.meta.url))));}
    catch(error){if(error.code==='ENOENT') return reply.code(404).send();throw error;}
  });
  app.get('/api/health',async()=>({status:'ok',stage:'pre-alpha',schema:db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version}));
  app.post('/api/auth/login',async(request,reply)=>{
    if(request.headers['x-watcher-request']!=='1') return reply.code(403).send({error:'Request header required'});
    const retry=consumeAuthAttempt(db,'login',request.ip);
    if(retry) return reply.header('retry-after',String(retry)).code(429).send({error:'Too many attempts'});
    const {username,password}=request.body||{};
    if(typeof username!=='string'||username.length>64||typeof password!=='string'||password.length>256) return reply.code(400).send({error:'Invalid credentials'});
    const user=db.prepare('SELECT u.id,u.username,u.password_hash,u.role,u.suspended,COALESCE(e.epoch,0) AS auth_epoch FROM users u LEFT JOIN auth_epochs e ON e.user_id=u.id WHERE u.username=?').get(username.toLowerCase());
    const valid=await passwordVerifier(password,user?.password_hash||await dummyHash);
    if(!user||user.suspended||!valid)return reply.code(401).send({error:'Invalid credentials'});
    const upgraded=user.password_hash.startsWith('scrypt:')&&validNewPassword(password)?await passwordHasher(password):null;
    let token,current;
    db.exec('BEGIN IMMEDIATE');
    try{
      current=db.prepare('SELECT u.id,u.username,u.role FROM users u LEFT JOIN auth_epochs e ON e.user_id=u.id WHERE u.id=? AND u.password_hash=? AND u.suspended=0 AND COALESCE(e.epoch,0)=?').get(user.id,user.password_hash,user.auth_epoch);
      if(!current){db.exec('ROLLBACK');return reply.code(401).send({error:'Invalid credentials'});}
      if(upgraded)db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(upgraded,user.id);
      token=issueSession(db,user.id);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    reply.header('set-cookie',cookie(token,86400));
    return {user:current};
  });
  app.post('/api/auth/register',async(request,reply)=>{
    if(request.headers['x-watcher-request']!=='1') return reply.code(403).send({error:'Request header required'});
    const retry=consumeAuthAttempt(db,'register',request.ip);
    if(retry) return reply.header('retry-after',String(retry)).code(429).send({error:'Too many attempts'});
    const {token,username,password}=request.body||{};
    if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token)||typeof username!=='string'||! /^[a-zA-Z0-9_.-]{3,64}$/.test(username)||!validNewPassword(password)) return reply.code(400).send({error:'Invalid registration'});
    const tokenHash=createHash('sha256').update(token).digest('hex');
    if(!db.prepare('SELECT id FROM invitations WHERE token_hash=? AND used_at IS NULL AND expires_at>? AND id NOT IN (SELECT invitation_id FROM invitation_revocations)').get(tokenHash,Date.now())) return reply.code(400).send({error:'Invitation is invalid or expired'});
    const hash=await hashPassword(password),id=randomUUID(),now=Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const invitation=db.prepare('UPDATE invitations SET used_at=? WHERE token_hash=? AND used_at IS NULL AND expires_at>? AND id NOT IN (SELECT invitation_id FROM invitation_revocations) RETURNING id').get(now,tokenHash,now);
      if(!invitation){db.exec('ROLLBACK');return reply.code(400).send({error:'Invitation is invalid or expired'});}
      if(db.prepare('SELECT id FROM users WHERE username=?').get(username.toLowerCase())){db.exec('ROLLBACK');return reply.code(409).send({error:'Username already exists'});}
      db.prepare("INSERT INTO users(id,username,password_hash,role) VALUES(?,?,?,'user')").run(id,username.toLowerCase(),hash);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(id,`invitation.redeem:${invitation.id}`,now);
      db.exec('COMMIT');
      return reply.code(201).send({message:'Account created. Please sign in.'});
    } catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/auth/me',async(request,reply)=>{
    const token=cookies(request.headers.cookie)[sessionCookie],user=sessionUser(db,token);
    if(!user) return reply.code(401).send({error:'Authentication required'});
    return {user};
  });
  app.post('/api/auth/logout',async(request,reply)=>{
    if(request.headers['x-watcher-request']!=='1') return reply.code(403).send({error:'Request header required'});
    revokeSession(db,cookies(request.headers.cookie)[sessionCookie]);
    reply.header('set-cookie',cookie('',0));
    return reply.code(204).send();
  });
  app.post('/api/auth/logout-all',async(request,reply)=>{
    if(request.headers['x-watcher-request']!=='1')return reply.code(403).send({error:'Request header required'});
    const token=cookies(request.headers.cookie)[sessionCookie];
    db.exec('BEGIN IMMEDIATE');
    try{
      const user=sessionUser(db,token);
      if(!user){db.exec('ROLLBACK');return reply.code(401).send({error:'Authentication required'});}
      db.prepare('INSERT INTO auth_epochs(user_id,epoch) VALUES(?,1) ON CONFLICT(user_id) DO UPDATE SET epoch=epoch+1').run(user.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(user.id,'session.revoke_all',Date.now());
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    reply.header('set-cookie',cookie('',0));
    return reply.code(204).send();
  });
  app.post('/api/auth/password',async(request,reply)=>{
    if(request.headers['x-watcher-request']!=='1') return reply.code(403).send({error:'Request header required'});
    const token=cookies(request.headers.cookie)[sessionCookie],user=sessionUser(db,token);
    if(!user) return reply.code(401).send({error:'Authentication required'});
    const retry=consumeAuthAttempt(db,'password',user.id);
    if(retry) return reply.header('retry-after',String(retry)).code(429).send({error:'Too many attempts'});
    const {currentPassword,newPassword}=request.body||{};
    if(typeof currentPassword!=='string'||!validNewPassword(newPassword)) return reply.code(400).send({error:'Invalid password'});
    const stored=db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.id);
    if(!await passwordVerifier(currentPassword,stored.password_hash)) return reply.code(401).send({error:'Invalid credentials'});
    const hash=await passwordHasher(newPassword);
    db.exec('BEGIN IMMEDIATE');
    try {
      if(sessionUser(db,token)?.id!==user.id){db.exec('ROLLBACK');return reply.code(401).send({error:'Authentication required'});}
      const updated=db.prepare('UPDATE users SET password_hash=? WHERE id=? AND password_hash=? AND suspended=0').run(hash,user.id,stored.password_hash);
      if(!updated.changes){db.exec('ROLLBACK');return reply.code(409).send({error:'Account changed; try again'});}
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      db.exec('COMMIT');
    } catch(error){db.exec('ROLLBACK');throw error;}
    reply.header('set-cookie',cookie('',0));
    return reply.code(204).send();
  });
  const admin=async(request,reply)=>{
    const user=sessionUser(db,cookies(request.headers.cookie)[sessionCookie]);
    if(!user) return reply.code(401).send({error:'Authentication required'});
    if(user.role!=='admin') return reply.code(403).send({error:'Administrator required'});
    if(request.method!=='GET' && request.headers['x-watcher-request']!=='1') return reply.code(403).send({error:'Request header required'});
    request.adminUser=user;
  };
  app.get('/api/admin/operations',{preHandler:admin},async()=>{
    const now=Date.now(),usageDay=new Date(now).toISOString().slice(0,10);
    db.exec('BEGIN');
    try{const snapshot={stage:'pre-alpha',asOf:new Date(now).toISOString(),schema:db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version,
      localSocketConfigured:!!localTransport,localEmbeddingsEnabled:!!localTransport&&enableLocalEmbeddings===true,
      activeLocalLeases:db.prepare('SELECT count(*) AS count FROM local_inference_leases WHERE expires_at>?').get(now).count,
      activeProviderAdminLeases:db.prepare('SELECT count(*) AS count FROM provider_admin_leases WHERE expires_at>?').get(now).count,
      activeCloudChatLeases:db.prepare('SELECT count(*) AS count FROM cloud_chat_leases WHERE expires_at>?').get(now).count,
      activeMcpLeases:db.prepare('SELECT count(*) AS count FROM mcp_leases WHERE expires_at>?').get(now).count,
      enabledProviders:db.prepare('SELECT count(*) AS count FROM providers WHERE enabled=1').get().count,
      enabledModels:db.prepare('SELECT count(*) AS count FROM models m JOIN providers p ON p.id=m.provider_id WHERE m.enabled=1 AND p.enabled=1').get().count,
      enabledModelsWithCurrentChecks:modelMetadata(db.prepare('SELECT m.id FROM models m JOIN providers p ON p.id=m.provider_id JOIN model_checks c ON c.model_id=m.id WHERE m.enabled=1 AND p.enabled=1').all()).filter(model=>model.capabilities.verified.includes('streaming_chat')).length,
      enabledModelsWithoutProviderOutputLimit:db.prepare("SELECT count(*) AS count FROM models m JOIN providers p ON p.id=m.provider_id JOIN provider_options o ON o.provider_id=p.id WHERE m.enabled=1 AND p.enabled=1 AND o.output_limit_parameter='none'").get().count,
      providersWithoutEnabledModels:db.prepare('SELECT count(*) AS count FROM providers p WHERE p.enabled=1 AND NOT EXISTS(SELECT 1 FROM models m WHERE m.provider_id=p.id AND m.enabled=1)').get().count,
      enabledRestrictedModelsWithoutActiveGrants:db.prepare('SELECT count(*) AS count FROM models m JOIN providers p ON p.id=m.provider_id JOIN model_restrictions r ON r.model_id=m.id WHERE m.enabled=1 AND p.enabled=1 AND NOT EXISTS(SELECT 1 FROM model_access_grants g JOIN users u ON u.id=g.user_id WHERE g.model_id=m.id AND u.suspended=0)').get().count,
      enabledLocalProvidersWithoutSocket:localTransport?0:db.prepare('SELECT count(*) AS count FROM providers p JOIN local_providers l ON l.provider_id=p.id WHERE p.enabled=1').get().count,
      configuredMcpConnections:db.prepare('SELECT count(*) AS count FROM mcp_connections').get().count,
      usageDay,inferenceRequests:db.prepare('SELECT COALESCE(sum(requests),0) AS count FROM usage_daily WHERE day=?').get(usageDay).count,
      mcpToolCalls:db.prepare('SELECT COALESCE(sum(calls),0) AS count FROM mcp_usage WHERE day=?').get(usageDay).count};
      db.exec('COMMIT');return snapshot;
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/admin/usage',{preHandler:admin},async(request,reply)=>{
    const cursor=request.query.cursor;
    if(cursor!==undefined&&(typeof cursor!=='string'||!/^[a-zA-Z0-9_.-]{3,64}$/.test(cursor)))return reply.code(400).send({error:'Invalid usage cursor'});
    const day=new Date().toISOString().slice(0,10);
    const rows=db.prepare(`SELECT u.username,u.suspended,COALESCE(d.requests,0) AS inferenceRequests,
      COALESCE(q.daily_request_limit,(SELECT CAST(value AS INTEGER) FROM settings WHERE key='daily_request_limit'),100) AS inferenceLimit,
      COALESCE(m.calls,0) AS mcpToolCalls,? AS mcpLimit
      FROM users u LEFT JOIN usage_daily d ON d.user_id=u.id AND d.day=? LEFT JOIN mcp_usage m ON m.user_id=u.id AND m.day=?
      LEFT JOIN user_quotas q ON q.user_id=u.id WHERE u.username>? ORDER BY u.username LIMIT 51`).all(MCP_DAILY_LIMIT,day,day,cursor??'');
    const more=rows.length>50,accounts=rows.slice(0,50);
    return {day,accounts,nextCursor:more?accounts[accounts.length-1].username:null};
  });
  app.get('/api/admin/users',{preHandler:admin},async()=>({users:db.prepare('SELECT u.id,u.username,u.role,u.suspended,q.daily_request_limit FROM users u LEFT JOIN user_quotas q ON q.user_id=u.id ORDER BY u.username').all()}));
  app.get('/api/admin/audit',{preHandler:admin},async(request,reply)=>{
    const {before,category,actor}=request.query;
    if(before!==undefined&&(typeof before!=='string'||!/^[1-9][0-9]*$/.test(before)||!Number.isSafeInteger(Number(before))))return reply.code(400).send({error:'Invalid audit cursor'});
    if(category!==undefined&&!['user','session','invitation','provider','model','mcp','connector','settings'].includes(category))return reply.code(400).send({error:'Invalid audit category'});
    if(actor!==undefined&&(typeof actor!=='string'||!actor||actor.length>128||!actor.isWellFormed()||/[\p{Cc}]/u.test(actor)))return reply.code(400).send({error:'Invalid audit actor'});
    const actorClause=actor===undefined?'':' AND a.actor_id=?';
    const rows=db.prepare(`SELECT a.id,a.action,a.created_at,u.username AS actor FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_id WHERE a.id<? AND (? IS NULL OR a.action LIKE ?)${actorClause} ORDER BY a.id DESC LIMIT 51`).all(before===undefined?Number.MAX_SAFE_INTEGER:Number(before),category??null,category?`${category}.%`:null,...(actor===undefined?[]:[actor]));
    const more=rows.length>50,events=rows.slice(0,50);
    return {events,nextBefore:more?events.at(-1).id:null};
  });
  app.put('/api/admin/users/:id/quota',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!Object.hasOwn(body,'dailyRequestLimit')||(body.dailyRequestLimit!==null&&(!Number.isInteger(body.dailyRequestLimit)||body.dailyRequestLimit<1||body.dailyRequestLimit>10000)))return reply.code(400).send({error:'Invalid account limit'});
    db.exec('BEGIN IMMEDIATE');
    try {
      if(!db.prepare('SELECT id FROM users WHERE id=?').get(request.params.id)){db.exec('ROLLBACK');return reply.code(404).send({error:'Account not found'});}
      if(body.dailyRequestLimit===null)db.prepare('DELETE FROM user_quotas WHERE user_id=?').run(request.params.id);
      else db.prepare('INSERT INTO user_quotas(user_id,daily_request_limit) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET daily_request_limit=excluded.daily_request_limit').run(request.params.id,body.dailyRequestLimit);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`user.quota:${request.params.id}`,Date.now());
      db.exec('COMMIT');return {dailyRequestLimit:body.dailyRequestLimit};
    } catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/admin/connectors',{preHandler:admin},async()=>({connectors:connectors.list().map(connector=>connector.version===2?{...connector,operations:connector.operations.map(operation=>({...operation,fingerprint:connectorOperationFingerprint(connector,operation)}))}:connector)}));
  app.get('/api/admin/mcp-connections',{preHandler:admin},async()=>({connections:db.prepare('SELECT c.id,c.name,c.endpoint,c.credential_ciphertext IS NOT NULL AS has_credential,COALESCE(e.epoch,0) AS config_epoch FROM mcp_connections c LEFT JOIN mcp_connection_epochs e ON e.connection_id=c.id ORDER BY c.name,c.id').all()}));
  app.post('/api/admin/mcp-connections',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['name','endpoint','credential'].includes(key)))return reply.code(400).send({error:'Invalid connection'});
    const {name,endpoint,credential}=body;
    if(credential!==undefined&&(!validHeaderCredential(credential)))return reply.code(400).send({error:'Invalid credential'});
    let details;try{details=providerDetails(name,endpoint);}catch(error){return reply.code(400).send({error:error.message});}
    const id=randomUUID();let ciphertext=null;
    if(credential!==undefined){try{ciphertext=encryptCredential(credential,`mcp:${id}`);}catch{return reply.code(503).send({error:'Credential encryption is not configured'});}}
    db.exec('BEGIN IMMEDIATE');
    try{
      db.prepare('INSERT INTO mcp_connections(id,name,endpoint,credential_ciphertext) VALUES(?,?,?,?)').run(id,details.name,details.endpoint,ciphertext);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`mcp.create:${id}`,Date.now());
      db.exec('COMMIT');return reply.code(201).send({connection:{id,...details,has_credential:Number(ciphertext!==null)}});
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.delete('/api/admin/mcp-connections/:id',{preHandler:admin},async(request,reply)=>{
    db.exec('BEGIN IMMEDIATE');
    try{
      const result=db.prepare('DELETE FROM mcp_connections WHERE id=?').run(request.params.id);
      if(!result.changes){db.exec('ROLLBACK');return reply.code(404).send({error:'Connection not found'});}
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`mcp.delete:${request.params.id}`,Date.now());
      db.exec('COMMIT');return reply.code(204).send();
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/mcp-connections/:id/endpoint',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==3||typeof body.endpoint!=='string'||body.acknowledgeAccessReset!==true||!Number.isSafeInteger(body.expectedEpoch)||body.expectedEpoch<0)return reply.code(400).send({error:'Invalid connection update'});
    let endpoint;try{endpoint=providerDetails('MCP',body.endpoint).endpoint;}catch(error){return reply.code(400).send({error:error.message});}
    db.exec('BEGIN IMMEDIATE');
    try{
      const current=db.prepare('SELECT c.endpoint,COALESCE(e.epoch,0) AS epoch FROM mcp_connections c LEFT JOIN mcp_connection_epochs e ON e.connection_id=c.id WHERE c.id=?').get(request.params.id);
      if(!current){db.exec('ROLLBACK');return reply.code(404).send({error:'Connection not found'});}
      if(current.epoch!==body.expectedEpoch){db.exec('ROLLBACK');return reply.code(409).send({error:'Connection changed; reload administration and review it again'});}
      if(current.endpoint!==endpoint){
        db.prepare('UPDATE mcp_connections SET endpoint=?,credential_ciphertext=NULL WHERE id=?').run(endpoint,request.params.id);
        db.prepare('DELETE FROM mcp_grants WHERE connection_id=?').run(request.params.id);
        db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`mcp.endpoint:${request.params.id}`,Date.now());
      }
      db.exec('COMMIT');return {changed:current.endpoint!==endpoint};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/mcp-connections/:id/credential',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==2||!Object.hasOwn(body,'credential')||(body.credential!==null&&(!validHeaderCredential(body.credential)))||!Number.isSafeInteger(body.expectedEpoch)||body.expectedEpoch<0)return reply.code(400).send({error:'Invalid credential'});
    let ciphertext=null;
    if(body.credential!==null){try{ciphertext=encryptCredential(body.credential,`mcp:${request.params.id}`);}catch{return reply.code(503).send({error:'Credential encryption is not configured'});}}
    db.exec('BEGIN IMMEDIATE');
    try{
      const current=db.prepare('SELECT COALESCE(e.epoch,0) AS epoch FROM mcp_connections c LEFT JOIN mcp_connection_epochs e ON e.connection_id=c.id WHERE c.id=?').get(request.params.id);
      if(!current){db.exec('ROLLBACK');return reply.code(404).send({error:'Connection not found'});}
      if(current.epoch!==body.expectedEpoch){db.exec('ROLLBACK');return reply.code(409).send({error:'Connection changed; reload administration before updating its credential'});}
      db.prepare('UPDATE mcp_connections SET credential_ciphertext=? WHERE id=?').run(ciphertext,request.params.id);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`mcp.credential:${request.params.id}`,Date.now());
      db.exec('COMMIT');return reply.code(204).send();
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  const mcpToolAllowed=(connectionId,userId,name)=>!!db.prepare(`SELECT 1 WHERE
    (NOT EXISTS(SELECT 1 FROM mcp_tool_restrictions WHERE connection_id=?) OR EXISTS(SELECT 1 FROM mcp_tool_allowlist WHERE connection_id=? AND tool_name=?))
    AND (NOT EXISTS(SELECT 1 FROM mcp_user_tool_restrictions WHERE connection_id=? AND user_id=?) OR EXISTS(SELECT 1 FROM mcp_user_tool_allowlist WHERE connection_id=? AND user_id=? AND tool_name=?))`).get(connectionId,connectionId,name,connectionId,userId,connectionId,userId,name);
  const validToolPolicy=body=>!!body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).length===3&&typeof body.restricted==='boolean'&&Array.isArray(body.names)&&body.names.length<=100&&body.names.every(name=>typeof name==='string'&&/^[A-Za-z0-9_.-]{1,128}$/.test(name))&&new Set(body.names).size===body.names.length&&(body.restricted||!body.names.length)&&Number.isSafeInteger(body.expectedEpoch)&&body.expectedEpoch>=0;
  app.get('/api/admin/mcp-connections/:id/tool-policy',{preHandler:admin},async(request,reply)=>{
    db.exec('BEGIN');
    try{
      const connection=db.prepare('SELECT c.id,COALESCE(e.epoch,0) AS epoch FROM mcp_connections c LEFT JOIN mcp_connection_epochs e ON e.connection_id=c.id WHERE c.id=?').get(request.params.id);
      if(!connection){db.exec('ROLLBACK');return reply.code(404).send({error:'Connection not found'});}
      const restricted=!!db.prepare('SELECT 1 FROM mcp_tool_restrictions WHERE connection_id=?').get(connection.id);
      const names=db.prepare('SELECT tool_name FROM mcp_tool_allowlist WHERE connection_id=? ORDER BY tool_name').all(connection.id).map(row=>row.tool_name);
      db.exec('COMMIT');return {restricted,names,epoch:connection.epoch};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/mcp-connections/:id/tool-policy',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!validToolPolicy(body))return reply.code(400).send({error:'Invalid tool policy'});
    db.exec('BEGIN IMMEDIATE');
    try{
      const connection=db.prepare('SELECT c.id,COALESCE(e.epoch,0) AS epoch FROM mcp_connections c LEFT JOIN mcp_connection_epochs e ON e.connection_id=c.id WHERE c.id=?').get(request.params.id);
      if(!connection){db.exec('ROLLBACK');return reply.code(404).send({error:'Connection not found'});}
      if(connection.epoch!==body.expectedEpoch){db.exec('ROLLBACK');return reply.code(409).send({error:'Connection changed; reload the tool policy before saving'});}
      const restricted=!!db.prepare('SELECT 1 FROM mcp_tool_restrictions WHERE connection_id=?').get(connection.id);
      const names=db.prepare('SELECT tool_name FROM mcp_tool_allowlist WHERE connection_id=? ORDER BY tool_name').all(connection.id).map(row=>row.tool_name),requested=[...body.names].sort();
      if(restricted!==body.restricted||JSON.stringify(names)!==JSON.stringify(requested)){
        db.prepare('DELETE FROM mcp_tool_allowlist WHERE connection_id=?').run(connection.id);
        db.prepare('DELETE FROM mcp_tool_restrictions WHERE connection_id=?').run(connection.id);
        if(body.restricted){db.prepare('INSERT INTO mcp_tool_restrictions VALUES(?)').run(connection.id);const add=db.prepare('INSERT INTO mcp_tool_allowlist VALUES(?,?)');for(const name of requested)add.run(connection.id,name);}
      }
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`mcp.tool_policy:${connection.id}`,Date.now());
      const epoch=db.prepare('SELECT epoch FROM mcp_connection_epochs WHERE connection_id=?').get(connection.id).epoch;
      db.exec('COMMIT');return {restricted:body.restricted,names:requested,epoch};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  const getMcpPolicyGrant=(connectionId,userId)=>db.prepare('SELECT g.connection_id,g.user_id,COALESCE(e.epoch,0) AS epoch FROM mcp_grants g JOIN users u ON u.id=g.user_id LEFT JOIN mcp_grant_epochs e ON e.connection_id=g.connection_id AND e.user_id=g.user_id WHERE g.connection_id=? AND g.user_id=? AND u.suspended=0').get(connectionId,userId);
  app.get('/api/admin/mcp-connections/:id/grants/:userId/tool-policy',{preHandler:admin},async(request,reply)=>{
    db.exec('BEGIN');
    try{
      const grant=getMcpPolicyGrant(request.params.id,request.params.userId);
      if(!grant){db.exec('ROLLBACK');return reply.code(404).send({error:'Account grant unavailable'});}
      const restricted=!!db.prepare('SELECT 1 FROM mcp_user_tool_restrictions WHERE connection_id=? AND user_id=?').get(grant.connection_id,grant.user_id);
      const names=db.prepare('SELECT tool_name FROM mcp_user_tool_allowlist WHERE connection_id=? AND user_id=? ORDER BY tool_name').all(grant.connection_id,grant.user_id).map(row=>row.tool_name);
      db.exec('COMMIT');return {restricted,names,epoch:grant.epoch};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/mcp-connections/:id/grants/:userId/tool-policy',{preHandler:admin},async(request,reply)=>{
    const body=request.body;if(!validToolPolicy(body))return reply.code(400).send({error:'Invalid tool policy'});
    db.exec('BEGIN IMMEDIATE');
    try{
      const grant=getMcpPolicyGrant(request.params.id,request.params.userId);
      if(!grant){db.exec('ROLLBACK');return reply.code(404).send({error:'Account grant unavailable'});}
      if(grant.epoch!==body.expectedEpoch){db.exec('ROLLBACK');return reply.code(409).send({error:'Account grant changed; reload the tool policy before saving'});}
      const restricted=!!db.prepare('SELECT 1 FROM mcp_user_tool_restrictions WHERE connection_id=? AND user_id=?').get(grant.connection_id,grant.user_id);
      const names=db.prepare('SELECT tool_name FROM mcp_user_tool_allowlist WHERE connection_id=? AND user_id=? ORDER BY tool_name').all(grant.connection_id,grant.user_id).map(row=>row.tool_name),requested=[...body.names].sort();
      if(restricted!==body.restricted||JSON.stringify(names)!==JSON.stringify(requested)){
        db.prepare('DELETE FROM mcp_user_tool_allowlist WHERE connection_id=? AND user_id=?').run(grant.connection_id,grant.user_id);
        db.prepare('DELETE FROM mcp_user_tool_restrictions WHERE connection_id=? AND user_id=?').run(grant.connection_id,grant.user_id);
        if(body.restricted){db.prepare('INSERT INTO mcp_user_tool_restrictions VALUES(?,?)').run(grant.connection_id,grant.user_id);const add=db.prepare('INSERT INTO mcp_user_tool_allowlist VALUES(?,?,?)');for(const name of requested)add.run(grant.connection_id,grant.user_id,name);}
      }
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`mcp.user_tool_policy:${grant.connection_id}:${grant.user_id}`,Date.now());
      const epoch=db.prepare('SELECT epoch FROM mcp_grant_epochs WHERE connection_id=? AND user_id=?').get(grant.connection_id,grant.user_id).epoch;
      db.exec('COMMIT');return {restricted:body.restricted,names:requested,epoch};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/admin/mcp-connections/:id/grants',{preHandler:admin},async(request,reply)=>{
    db.exec('BEGIN');
    try{
      const connection=db.prepare('SELECT COALESCE(e.epoch,0) AS epoch FROM mcp_connections c LEFT JOIN mcp_connection_epochs e ON e.connection_id=c.id WHERE c.id=?').get(request.params.id);
      if(!connection){db.exec('ROLLBACK');return reply.code(404).send({error:'Connection not found'});}
      const grants=db.prepare('SELECT u.id,u.username FROM mcp_grants g JOIN users u ON u.id=g.user_id WHERE g.connection_id=? ORDER BY u.username').all(request.params.id);
      const accounts=db.prepare('SELECT u.id,COALESCE(e.epoch,0) AS epoch FROM users u LEFT JOIN mcp_grant_epochs e ON e.user_id=u.id AND e.connection_id=? ORDER BY u.username').all(request.params.id);
      db.exec('COMMIT');return {grants,accounts,configEpoch:connection.epoch};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/mcp-connections/:id/grants/:userId',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==3||typeof body.granted!=='boolean'||!Number.isSafeInteger(body.expectedConnectionEpoch)||body.expectedConnectionEpoch<0||!Number.isSafeInteger(body.expectedGrantEpoch)||body.expectedGrantEpoch<0)return reply.code(400).send({error:'Invalid grant'});
    db.exec('BEGIN IMMEDIATE');
    try{
      const connection=db.prepare('SELECT COALESCE(e.epoch,0) AS epoch FROM mcp_connections c LEFT JOIN mcp_connection_epochs e ON e.connection_id=c.id WHERE c.id=?').get(request.params.id);
      if(!connection){db.exec('ROLLBACK');return reply.code(404).send({error:'Connection not found'});}
      if(!db.prepare('SELECT id FROM users WHERE id=? AND (?=0 OR suspended=0)').get(request.params.userId,Number(body.granted))){db.exec('ROLLBACK');return reply.code(404).send({error:'Account unavailable'});}
      const grantEpoch=db.prepare('SELECT COALESCE((SELECT epoch FROM mcp_grant_epochs WHERE connection_id=? AND user_id=?),0) AS epoch').get(request.params.id,request.params.userId).epoch;
      if(connection.epoch!==body.expectedConnectionEpoch||grantEpoch!==body.expectedGrantEpoch){db.exec('ROLLBACK');return reply.code(409).send({error:'Connection or account access changed; reload and review access again'});}
      if(body.granted)db.prepare('INSERT OR IGNORE INTO mcp_grants(connection_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run(request.params.id,request.params.userId,request.adminUser.id,Date.now());
      else db.prepare('DELETE FROM mcp_grants WHERE connection_id=? AND user_id=?').run(request.params.id,request.params.userId);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`mcp.${body.granted?'grant':'revoke'}:${request.params.id}:${request.params.userId}`,Date.now());
      db.exec('COMMIT');return {granted:body.granted};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.post('/api/admin/mcp-connections/:id/check',{preHandler:admin},async(request,reply)=>{
    if(request.body&&(typeof request.body!=='object'||Array.isArray(request.body)||Object.keys(request.body).length))return reply.code(400).send({error:'Invalid check request'});
    const token=cookies(request.headers.cookie)[sessionCookie];
    const getConnection=()=>db.prepare('SELECT c.id,c.endpoint,c.credential_ciphertext,COALESCE(e.epoch,0) AS epoch FROM mcp_connections c LEFT JOIN mcp_connection_epochs e ON e.connection_id=c.id WHERE c.id=?').get(request.params.id);
    const connection=getConnection();
    if(!connection)return reply.code(404).send({error:'Connection not found'});
    const getAdminEpoch=()=>db.prepare('SELECT COALESCE((SELECT epoch FROM admin_role_epochs WHERE user_id=?),0) AS epoch').get(request.adminUser.id).epoch;
    const adminEpoch=getAdminEpoch();
    const stillAuthorized=()=>{const user=sessionUser(db,token),current=getConnection();return user?.id===request.adminUser.id&&user.role==='admin'&&getAdminEpoch()===adminEpoch&&current?.epoch===connection.epoch;};
    if(activeMcpChecks>=2)return reply.code(429).send({error:'Too many MCP checks in progress'});
    const retry=consumeAuthAttempt(db,'mcp-admin-check',request.adminUser.id);
    if(retry)return reply.header('retry-after',String(retry)).code(429).send({error:'Too many MCP checks; try again later'});
    let credential;
    try{if(connection.credential_ciphertext)credential=decryptCredential(connection.credential_ciphertext,`mcp:${connection.id}`);}catch{return reply.code(503).send({error:'Connection credential is unavailable'});}
    db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`mcp.check:${connection.id}`,Date.now());
    const lease=acquireMcpLease(db);
    if(!lease)return reply.code(429).send({error:'Too many MCP requests in progress'});
    activeMcpChecks++;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000),detach=cancelOnDisconnect(reply,controller);let client;
    const watch=setInterval(()=>{try{if(stillAuthorized())return;}catch{}controller.abort();},1000);watch.unref();
    try{
      client=createMcpClient(mcpTransportFactory(connection.endpoint,{credential}));
      await client.initialize(controller.signal);
      if(controller.signal.aborted||!stillAuthorized())return reply.code(403).send({error:'Administrator or connection access changed'});
      const tools=await client.listTools(controller.signal);
      if(controller.signal.aborted||!stillAuthorized())return reply.code(403).send({error:'Administrator or connection access changed'});
      return {tools:tools.map(tool=>({name:tool.name}))};
    }catch{return reply.code(502).send({error:'MCP connection check failed'});}
    finally{clearTimeout(timer);clearInterval(watch);detach();try{await client?.close();}catch{}try{releaseMcpLease(db,lease);}finally{activeMcpChecks--;}}
  });
  app.get('/api/mcp-connections',async(request,reply)=>{
    const user=sessionUser(db,cookies(request.headers.cookie)[sessionCookie]);
    if(!user)return reply.code(401).send({error:'Authentication required'});
    return {connections:db.prepare('SELECT c.id,c.name FROM mcp_connections c JOIN mcp_grants g ON g.connection_id=c.id WHERE g.user_id=? ORDER BY c.name,c.id').all(user.id)};
  });
  app.post('/api/mcp-connections/:id/tools',async(request,reply)=>{
    const token=cookies(request.headers.cookie)[sessionCookie],user=sessionUser(db,token);
    if(!user)return reply.code(401).send({error:'Authentication required'});
    if(request.headers['x-watcher-request']!=='1')return reply.code(403).send({error:'Request header required'});
    if(request.body&&(typeof request.body!=='object'||Array.isArray(request.body)||Object.keys(request.body).length))return reply.code(400).send({error:'Invalid request'});
    const getConnection=()=>db.prepare('SELECT c.id,c.endpoint,c.credential_ciphertext,COALESCE(e.epoch,0) AS epoch,COALESCE(ce.epoch,0) AS connection_epoch FROM mcp_connections c JOIN mcp_grants g ON g.connection_id=c.id JOIN users u ON u.id=g.user_id LEFT JOIN mcp_grant_epochs e ON e.connection_id=g.connection_id AND e.user_id=g.user_id LEFT JOIN mcp_connection_epochs ce ON ce.connection_id=c.id WHERE c.id=? AND u.id=? AND u.suspended=0').get(request.params.id,user.id);
    const connection=getConnection();
    if(!connection)return reply.code(404).send({error:'Connection unavailable'});
    if(activeMcpChecks>=2)return reply.code(429).send({error:'Too many MCP checks in progress'});
    const retry=consumeAuthAttempt(db,'mcp-discovery',user.id);
    if(retry)return reply.header('retry-after',String(retry)).code(429).send({error:'Too many MCP discoveries; try again later'});
    let credential;
    try{if(connection.credential_ciphertext)credential=decryptCredential(connection.credential_ciphertext,`mcp:${connection.id}`);}catch{return reply.code(503).send({error:'Connection credential is unavailable'});}
    db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(user.id,`mcp.discover:${connection.id}`,Date.now());
    const lease=acquireMcpLease(db);
    if(!lease)return reply.code(429).send({error:'Too many MCP requests in progress'});
    activeMcpChecks++;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000),detach=cancelOnDisconnect(reply,controller),stopWatching=watchMcpAccess(db,token,user.id,connection,getConnection,controller);let client;
    try{
      client=createMcpClient(mcpTransportFactory(connection.endpoint,{credential}));
      await client.initialize(controller.signal);
      const initialized=getConnection();
      if(controller.signal.aborted||!sessionUser(db,token)||!initialized||initialized.epoch!==connection.epoch||initialized.connection_epoch!==connection.connection_epoch)return reply.code(404).send({error:'Connection unavailable'});
      const tools=await client.listTools(controller.signal);
      const current=getConnection();
      if(!sessionUser(db,token)||!current||current.endpoint!==connection.endpoint||current.credential_ciphertext!==connection.credential_ciphertext||current.epoch!==connection.epoch||current.connection_epoch!==connection.connection_epoch||controller.signal.aborted)return reply.code(404).send({error:'Connection unavailable'});
      const visible=tools.filter(tool=>mcpToolAllowed(connection.id,user.id,tool.name)).map(tool=>mcpReview(tool,token,connection));
      const final=getConnection();if(!sessionUser(db,token)||!final||final.epoch!==connection.epoch||final.connection_epoch!==connection.connection_epoch||controller.signal.aborted)return reply.code(404).send({error:'Connection unavailable'});
      return {tools:visible};
    }catch{return reply.code(502).send({error:'MCP connection check failed'});}
    finally{clearTimeout(timer);detach();stopWatching();try{await client?.close();}catch{}try{releaseMcpLease(db,lease);}finally{activeMcpChecks--;}}
  });
  app.post('/api/mcp-connections/:id/approvals',async(request,reply)=>{
    const token=cookies(request.headers.cookie)[sessionCookie],user=sessionUser(db,token);
    if(!user)return reply.code(401).send({error:'Authentication required'});
    if(request.headers['x-watcher-request']!=='1')return reply.code(403).send({error:'Request header required'});
    if(!validMcpCall(request.body,false))return reply.code(400).send({error:'Invalid approval request'});
    const now=Date.now(),ticket=randomBytes(32).toString('hex'),tokenHash=createHash('sha256').update(ticket).digest('hex'),sessionHash=createHash('sha256').update(token).digest('hex');
    db.exec('BEGIN IMMEDIATE');
    try{
      const connection=db.prepare('SELECT c.id,COALESCE(e.epoch,0) AS epoch,COALESCE(ce.epoch,0) AS connection_epoch FROM mcp_connections c JOIN mcp_grants g ON g.connection_id=c.id JOIN users u ON u.id=g.user_id LEFT JOIN mcp_grant_epochs e ON e.connection_id=g.connection_id AND e.user_id=g.user_id LEFT JOIN mcp_connection_epochs ce ON ce.connection_id=c.id WHERE c.id=? AND u.id=? AND u.suspended=0').get(request.params.id,user.id);
      if(!connection||sessionUser(db,token)?.id!==user.id){db.exec('ROLLBACK');return reply.code(404).send({error:'Connection unavailable'});}
      if(!mcpToolAllowed(connection.id,user.id,request.body.name)){db.exec('ROLLBACK');return reply.code(404).send({error:'Tool unavailable'});}
      db.prepare('DELETE FROM mcp_approvals WHERE expires_at<=?').run(now);
      if(db.prepare('SELECT count(*) AS n FROM mcp_approvals WHERE user_id=?').get(user.id).n>=10||db.prepare('SELECT count(*) AS n FROM mcp_approvals').get().n>=10000){db.exec('COMMIT');return reply.code(429).send({error:'Too many pending approvals; try again shortly'});}
      db.prepare('INSERT INTO mcp_approvals VALUES(?,?,?,?,?,?)').run(tokenHash,user.id,sessionHash,connection.id,approvalContext(ticket,token,connection,request.body),now+120000);
      db.exec('COMMIT');return reply.code(201).send({approval:ticket,expiresAt:now+120000});
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.post('/api/mcp-connections/:id/call',async(request,reply)=>{
    const token=cookies(request.headers.cookie)[sessionCookie],user=sessionUser(db,token);
    if(!user)return reply.code(401).send({error:'Authentication required'});
    if(request.headers['x-watcher-request']!=='1')return reply.code(403).send({error:'Request header required'});
    const body=request.body;
    if(!validMcpCall(body,true))return reply.code(400).send({error:'Invalid tool call or approval'});
    const getConnection=()=>db.prepare('SELECT c.id,c.endpoint,c.credential_ciphertext,COALESCE(e.epoch,0) AS epoch,COALESCE(ce.epoch,0) AS connection_epoch FROM mcp_connections c JOIN mcp_grants g ON g.connection_id=c.id JOIN users u ON u.id=g.user_id LEFT JOIN mcp_grant_epochs e ON e.connection_id=g.connection_id AND e.user_id=g.user_id LEFT JOIN mcp_connection_epochs ce ON ce.connection_id=c.id WHERE c.id=? AND u.id=? AND u.suspended=0').get(request.params.id,user.id);
    const connection=getConnection();
    if(!connection)return reply.code(404).send({error:'Connection unavailable'});
    if(activeMcpChecks>=2)return reply.code(429).send({error:'MCP capacity is full; the tool was not called. Try again later.',code:'mcp_capacity'});
    let credential;try{if(connection.credential_ciphertext)credential=decryptCredential(connection.credential_ciphertext,`mcp:${connection.id}`);}catch{return reply.code(503).send({error:'Connection credential is unavailable'});}
    const day=new Date().toISOString().slice(0,10);let lease;
    db.exec('BEGIN IMMEDIATE');
    try{
      const current=getConnection();
      if(!current||current.epoch!==connection.epoch||current.connection_epoch!==connection.connection_epoch||sessionUser(db,token)?.id!==user.id){db.exec('ROLLBACK');return reply.code(404).send({error:'Connection unavailable'});}
      if(!mcpToolAllowed(connection.id,user.id,body.name)){db.exec('ROLLBACK');return reply.code(404).send({error:'Tool unavailable'});}
      const ticketHash=createHash('sha256').update(body.approval).digest('hex'),sessionHash=createHash('sha256').update(token).digest('hex');
      const approval=db.prepare('DELETE FROM mcp_approvals WHERE token_hash=? AND user_id=? AND session_hash=? AND connection_id=? AND expires_at>? RETURNING context_hash').get(ticketHash,user.id,sessionHash,connection.id,Date.now());
      if(!approval){db.exec('ROLLBACK');return reply.code(409).send({error:'Approval is missing, expired or already used; review the call again'});}
      const expected=approvalContext(body.approval,token,connection,body);
      if(!timingSafeEqual(Buffer.from(approval.context_hash,'hex'),Buffer.from(expected,'hex'))){db.exec('COMMIT');return reply.code(409).send({error:'Call details changed; review the call again'});}
      db.prepare('INSERT OR IGNORE INTO mcp_usage(user_id,day,calls) VALUES(?,?,0)').run(user.id,day);
      const count=db.prepare('UPDATE mcp_usage SET calls=calls+1 WHERE user_id=? AND day=? AND calls<?').run(user.id,day,MCP_DAILY_LIMIT);
      if(!count.changes){db.exec('ROLLBACK');return reply.code(429).send({error:'Daily MCP call limit reached'});}
      lease=acquireMcpLeaseInTransaction(db);
      if(!lease){db.exec('ROLLBACK');return reply.code(429).send({error:'MCP capacity is full; the tool was not called. Try again later.',code:'mcp_capacity'});}
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(user.id,`mcp.call:${connection.id}:${body.name}`,Date.now());
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    activeMcpChecks++;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000),detach=cancelOnDisconnect(reply,controller),stopWatching=watchMcpAccess(db,token,user.id,connection,getConnection,controller);let client;
    try{
      client=createMcpClient(mcpTransportFactory(connection.endpoint,{credential}));
      await client.initialize(controller.signal);
      const initialized=getConnection();
      if(controller.signal.aborted||!sessionUser(db,token)||!initialized||initialized.epoch!==connection.epoch||initialized.connection_epoch!==connection.connection_epoch)return reply.code(404).send({error:'Connection unavailable'});
      const tools=await client.listTools(controller.signal);
      const tool=tools.find(tool=>tool.name===body.name);
      if(!tool)return reply.code(404).send({error:'Tool unavailable'});
      if(!timingSafeEqual(Buffer.from(mcpReview(tool,token,connection).reviewHash,'hex'),Buffer.from(body.reviewHash,'hex')))return reply.code(409).send({error:'Tool details changed. Discover and review the tool again.'});
      const validation=await validateMcpArguments(tool.inputSchema,body.arguments,controller.signal);
      if(validation==='invalid')return reply.code(422).send({error:'Arguments do not match the tool input schema'});
      if(validation!=='valid')return reply.code(422).send({error:'Tool input schema cannot be safely validated'});
      if(tool.outputSchema!==undefined){
        const outputSchemaStatus=await preflightMcpSchema(tool.outputSchema,controller.signal);
        if(outputSchemaStatus!=='valid')return reply.code(422).send({error:'Tool output schema cannot be safely validated; the tool was not called. This attempt counted against the MCP quota.',code:'mcp_output_schema_unsupported'});
      }
      const current=getConnection();
      if(!sessionUser(db,token)||!current||current.endpoint!==connection.endpoint||current.credential_ciphertext!==connection.credential_ciphertext||current.epoch!==connection.epoch||current.connection_epoch!==connection.connection_epoch||controller.signal.aborted)return reply.code(404).send({error:'Connection unavailable'});
      const result=await client.callTool(body.name,body.arguments,controller.signal);
      const after=getConnection();
      if(!sessionUser(db,token)||!after||after.endpoint!==connection.endpoint||after.credential_ciphertext!==connection.credential_ciphertext||after.epoch!==connection.epoch||after.connection_epoch!==connection.connection_epoch||controller.signal.aborted)return reply.code(409).send({error:'Access or connection changed during the call; its remote outcome may be unknown'});
      if(tool.outputSchema!==undefined&&result.isError!==true){
        if(!result.structuredContent)return reply.code(502).send({error:'Tool returned no structured result required by its output schema; the remote call may have changed data'});
        const outputValidation=await validateMcpArguments(tool.outputSchema,result.structuredContent,controller.signal);
        const final=getConnection();
        if(!sessionUser(db,token)||!final||final.epoch!==connection.epoch||final.connection_epoch!==connection.connection_epoch||controller.signal.aborted)return reply.code(409).send({error:'Access or connection changed during the call; its remote outcome may be unknown'});
        if(outputValidation!=='valid')return reply.code(502).send({error:'Tool structured result could not be validated against its output schema; the remote call may have changed data'});
      }
      return {result};
    }catch{return reply.code(502).send({error:'MCP tool call failed; its remote outcome may be unknown'});}
    finally{clearTimeout(timer);detach();stopWatching();try{await client?.close();}catch{}try{releaseMcpLease(db,lease);}finally{activeMcpChecks--;}}
  });
  app.get('/api/admin/connectors/:id/grants',{preHandler:admin},async(request,reply)=>{
    if(!connectors.list().some(c=>c.id===request.params.id))return reply.code(404).send({error:'Connector not found'});
    db.exec('BEGIN');
    try{
      const grants=db.prepare('SELECT u.id,u.username,u.suspended FROM connector_grants g JOIN users u ON u.id=g.user_id WHERE g.connector_id=? ORDER BY u.username').all(request.params.id);
      const accounts=db.prepare('SELECT u.id,COALESCE(e.epoch,0) AS epoch FROM users u LEFT JOIN connector_grant_epochs e ON e.user_id=u.id AND e.connector_id=? ORDER BY u.username').all(request.params.id);
      db.exec('COMMIT');return {grants,accounts};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/connectors/:id/grants/:userId',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==2||typeof body.granted!=='boolean'||!Number.isSafeInteger(body.expectedEpoch)||body.expectedEpoch<0)return reply.code(400).send({error:'Invalid grant'});
    const connector=connectors.list().find(c=>c.id===request.params.id&&c.environment==='server');
    if(!connector)return reply.code(404).send({error:'Connector not found'});
    if(body.granted&&!connector.available)return reply.code(409).send({error:'Connector unavailable'});
    db.exec('BEGIN IMMEDIATE');
    try {
      if(!db.prepare('SELECT id FROM users WHERE id=? AND (?=0 OR suspended=0)').get(request.params.userId,Number(body.granted))){db.exec('ROLLBACK');return reply.code(404).send({error:'Account unavailable'});}
      const epoch=db.prepare('SELECT COALESCE((SELECT epoch FROM connector_grant_epochs WHERE connector_id=? AND user_id=?),0) AS epoch').get(connector.id,request.params.userId).epoch;
      if(epoch!==body.expectedEpoch){db.exec('ROLLBACK');return reply.code(409).send({error:'Connector access changed; reload and review it again'});}
      if(body.granted){const result=db.prepare('INSERT OR IGNORE INTO connector_grants(connector_id,user_id,granted_by,created_at) VALUES(?,?,?,?)').run(connector.id,request.params.userId,request.adminUser.id,Date.now());if(result.changes)db.prepare('INSERT INTO connector_grant_epochs(connector_id,user_id,epoch) VALUES(?,?,1) ON CONFLICT(connector_id,user_id) DO UPDATE SET epoch=epoch+1').run(connector.id,request.params.userId);}
      else revokeConnectorGrant(db,connector.id,request.params.userId);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`connector.${body.granted?'grant':'revoke'}:${connector.id}:${request.params.userId}`,Date.now());
      db.exec('COMMIT');return {granted:body.granted};
    } catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/admin/connectors/:id/operations/:operationId/grants',{preHandler:admin},async(request,reply)=>{
    const connector=connectors.list().find(c=>c.id===request.params.id&&c.environment==='server'&&c.version===2);
    if(!connector?.operations?.some(operation=>operation.id===request.params.operationId))return reply.code(404).send({error:'Connector operation not found'});
    const fingerprint=connectorOperationFingerprint(connector,connector.operations.find(operation=>operation.id===request.params.operationId));
    db.exec('BEGIN');
    try{
      const rows=db.prepare('SELECT u.id,u.username,u.suspended,b.manifest_hash FROM connector_operation_grants g JOIN users u ON u.id=g.user_id LEFT JOIN connector_operation_bindings b ON b.connector_id=g.connector_id AND b.user_id=g.user_id AND b.operation_id=g.operation_id WHERE g.connector_id=? AND g.operation_id=? ORDER BY u.username').all(connector.id,request.params.operationId);
      const accounts=db.prepare('SELECT u.id,COALESCE(g.epoch,0) AS grantEpoch,COALESCE(o.epoch,0) AS operationEpoch FROM users u LEFT JOIN connector_grant_epochs g ON g.user_id=u.id AND g.connector_id=? LEFT JOIN connector_operation_epochs o ON o.user_id=u.id AND o.connector_id=? AND o.operation_id=? ORDER BY u.username').all(connector.id,connector.id,request.params.operationId);
      const sanitize=rows=>rows.map(({id,username,suspended})=>({id,username,suspended}));
      db.exec('COMMIT');return {fingerprint,accounts,grants:sanitize(rows.filter(row=>row.manifest_hash===fingerprint)),staleGrants:sanitize(rows.filter(row=>row.manifest_hash!==fingerprint))};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/connectors/:id/operations/:operationId/grants/:userId',{preHandler:admin},async(request,reply)=>{
    if(!request.body||typeof request.body!=='object'||Array.isArray(request.body)||typeof request.body.granted!=='boolean'||Object.keys(request.body).some(key=>!['granted','expectedFingerprint','expectedGrantEpoch','expectedOperationEpoch'].includes(key))||!Number.isSafeInteger(request.body.expectedGrantEpoch)||request.body.expectedGrantEpoch<0||!Number.isSafeInteger(request.body.expectedOperationEpoch)||request.body.expectedOperationEpoch<0||(request.body.granted?(typeof request.body.expectedFingerprint!=='string'||!/^[a-f0-9]{64}$/.test(request.body.expectedFingerprint)):Object.hasOwn(request.body,'expectedFingerprint')))return reply.code(400).send({error:'Invalid grant'});
    const connector=connectors.list().find(c=>c.id===request.params.id&&c.environment==='server'&&c.version===2);
    if(!connector?.operations?.some(operation=>operation.id===request.params.operationId))return reply.code(404).send({error:'Connector operation not found'});
    if(request.body.granted&&!connector.available)return reply.code(409).send({error:'Connector unavailable'});
    const fingerprint=connectorOperationFingerprint(connector,connector.operations.find(operation=>operation.id===request.params.operationId));
    if(request.body.granted&&request.body.expectedFingerprint!==fingerprint)return reply.code(409).send({error:'Operation declaration changed. Reload administration and review it again.'});
    db.exec('BEGIN IMMEDIATE');
    try{
      if(!db.prepare('SELECT g.user_id FROM connector_grants g JOIN users u ON u.id=g.user_id WHERE g.connector_id=? AND g.user_id=? AND u.suspended=0').get(connector.id,request.params.userId)){db.exec('ROLLBACK');return reply.code(404).send({error:'Account or connector grant unavailable'});}
      const grantEpoch=db.prepare('SELECT COALESCE((SELECT epoch FROM connector_grant_epochs WHERE connector_id=? AND user_id=?),0) AS epoch').get(connector.id,request.params.userId).epoch;
      const operationEpoch=db.prepare('SELECT COALESCE((SELECT epoch FROM connector_operation_epochs WHERE connector_id=? AND user_id=? AND operation_id=?),0) AS epoch').get(connector.id,request.params.userId,request.params.operationId).epoch;
      if(grantEpoch!==request.body.expectedGrantEpoch||operationEpoch!==request.body.expectedOperationEpoch){db.exec('ROLLBACK');return reply.code(409).send({error:'Connector or operation access changed; reload and review it again'});}
      if(request.body.granted){
        db.prepare('INSERT OR IGNORE INTO connector_operation_grants(connector_id,user_id,operation_id,granted_by,created_at) VALUES(?,?,?,?,?)').run(connector.id,request.params.userId,request.params.operationId,request.adminUser.id,Date.now());
        db.prepare('INSERT INTO connector_operation_bindings VALUES(?,?,?,?) ON CONFLICT(connector_id,user_id,operation_id) DO UPDATE SET manifest_hash=excluded.manifest_hash').run(connector.id,request.params.userId,request.params.operationId,fingerprint);
      }
      else db.prepare('DELETE FROM connector_operation_grants WHERE connector_id=? AND user_id=? AND operation_id=?').run(connector.id,request.params.userId,request.params.operationId);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`connector.operation_${request.body.granted?'grant':'revoke'}:${connector.id}:${request.params.operationId}:${request.params.userId}`,Date.now());
      db.exec('COMMIT');return {granted:request.body.granted};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/admin/invitations',{preHandler:admin},async(_request,reply)=>{
    reply.header('cache-control','no-store');
    return {invitations:db.prepare('SELECT i.id,i.expires_at,u.username AS created_by FROM invitations i JOIN users u ON u.id=i.created_by WHERE i.used_at IS NULL AND i.expires_at>? AND i.id NOT IN (SELECT invitation_id FROM invitation_revocations) ORDER BY i.expires_at DESC').all(Date.now())};
  });
  app.post('/api/admin/invitations/:id/revoke',{preHandler:admin},async(request,reply)=>{
    const now=Date.now();db.exec('BEGIN IMMEDIATE');
    try {
      const result=db.prepare('INSERT INTO invitation_revocations(invitation_id,revoked_by,revoked_at) SELECT id,?,? FROM invitations WHERE id=? AND used_at IS NULL AND expires_at>? AND id NOT IN (SELECT invitation_id FROM invitation_revocations)').run(request.adminUser.id,now,request.params.id,now);
      if(!result.changes){db.exec('ROLLBACK');return reply.code(404).send({error:'Pending invitation not found'});}
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`invitation.revoke:${request.params.id}`,now);
      db.exec('COMMIT');return reply.code(204).send();
    } catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.post('/api/admin/invitations',{preHandler:admin},async(request,reply)=>{
    const token=randomBytes(32).toString('hex'),id=randomUUID(),expiresAt=Date.now()+86400000;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO invitations(id,token_hash,created_by,expires_at) VALUES(?,?,?,?)').run(id,createHash('sha256').update(token).digest('hex'),request.adminUser.id,expiresAt);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`invitation.create:${id}`,Date.now());
      db.exec('COMMIT');
    } catch(error){db.exec('ROLLBACK');throw error;}
    return reply.header('cache-control','no-store').code(201).send({id,token,expiresAt});
  });
  const getSetting=(key,fallback)=>Number(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value??fallback);
  const modelAccessSql="(NOT EXISTS(SELECT 1 FROM model_restrictions r WHERE r.model_id=m.id) OR EXISTS(SELECT 1 FROM model_access_grants g WHERE g.model_id=m.id AND g.user_id=?))";
  const checkConfiguration=id=>db.prepare("SELECT m.id,m.model_id,m.enabled AS model_enabled,p.id AS provider_id,p.enabled AS provider_enabled,p.endpoint,p.credential_ciphertext,l.provider_id IS NOT NULL AS is_local,COALESCE(o.output_limit_parameter,'max_tokens') AS output_limit_parameter,COALESCE(a.mode,'bearer') AS auth_mode,COALESCE(e.epoch,0) AS epoch,COALESCE(pe.epoch,0) AS provider_epoch FROM models m JOIN providers p ON p.id=m.provider_id LEFT JOIN local_providers l ON l.provider_id=p.id LEFT JOIN provider_options o ON o.provider_id=p.id LEFT JOIN provider_auth_options a ON a.provider_id=p.id LEFT JOIN model_security_epochs e ON e.model_id=m.id LEFT JOIN provider_security_epochs pe ON pe.provider_id=p.id WHERE m.id=?").get(id);
  const checkPolicy=()=>db.prepare("SELECT COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key='max_output_tokens'),2048) AS maxTokens,COALESCE((SELECT epoch FROM synthetic_check_epochs WHERE id=1),0) AS epoch").get();
  const checkFingerprint=(config,policy=checkPolicy())=>createHash('sha256').update(JSON.stringify(['chat-stream-v10',config.provider_id,config.model_id,config.endpoint,config.credential_ciphertext,config.is_local,config.output_limit_parameter,config.is_local?localInferenceSocket:'',config.provider_epoch,config.epoch,Math.min(64,policy.maxTokens),policy.epoch])).digest('hex');
  const modelMetadata=rows=>{
    if(!rows.length)return [];
    const ids=JSON.stringify(rows.map(row=>row.id)),byModel=new Map(rows.map(row=>[row.id,[]])),checks=new Map(),policy=checkPolicy();
    for(const item of db.prepare('SELECT c.model_id,c.capability FROM json_each(?) selected JOIN model_capabilities c ON c.model_id=selected.value ORDER BY c.capability').all(ids))byModel.get(item.model_id)?.push(item.capability);
    const evidence=db.prepare(`SELECT m.id,m.model_id,m.enabled AS model_enabled,p.id AS provider_id,p.enabled AS provider_enabled,p.endpoint,p.credential_ciphertext,l.provider_id IS NOT NULL AS is_local,COALESCE(o.output_limit_parameter,'max_tokens') AS output_limit_parameter,COALESCE(pe.epoch,0) AS provider_epoch,COALESCE(me.epoch,0) AS epoch,c.config_hash,c.checked_at FROM json_each(?) selected JOIN models m ON m.id=selected.value JOIN model_checks c ON c.model_id=m.id JOIN providers p ON p.id=m.provider_id LEFT JOIN local_providers l ON l.provider_id=p.id LEFT JOIN provider_options o ON o.provider_id=p.id LEFT JOIN provider_security_epochs pe ON pe.provider_id=p.id LEFT JOIN model_security_epochs me ON me.model_id=m.id`).all(ids);
    for(const item of evidence)if(item.model_enabled&&item.provider_enabled&&item.config_hash===checkFingerprint(item,policy))checks.set(item.id,item.checked_at);
    return rows.map(row=>({...row,capabilities:{declared:byModel.get(row.id),verified:checks.has(row.id)?['streaming_chat']:[],checkedAt:checks.get(row.id)??null}}));
  };
  app.get('/api/admin/settings',{preHandler:admin},async()=>({dailyRequestLimit:getSetting('daily_request_limit',100),maxOutputTokens:getSetting('max_output_tokens',2048)}));
  app.put('/api/admin/settings',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length===0||Object.keys(body).some(key=>!['dailyRequestLimit','maxOutputTokens'].includes(key))||(Object.hasOwn(body,'dailyRequestLimit')&&(!Number.isInteger(body.dailyRequestLimit)||body.dailyRequestLimit<1||body.dailyRequestLimit>10000))||(Object.hasOwn(body,'maxOutputTokens')&&(!Number.isInteger(body.maxOutputTokens)||body.maxOutputTokens<1||body.maxOutputTokens>8192))) return reply.code(400).send({error:'Invalid usage limits'});
    db.exec('BEGIN IMMEDIATE');
    try {
      const save=db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
      if(Object.hasOwn(body,'dailyRequestLimit'))save.run('daily_request_limit',String(body.dailyRequestLimit));
      if(Object.hasOwn(body,'maxOutputTokens'))save.run('max_output_tokens',String(body.maxOutputTokens));
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,'settings.usage_limits',Date.now());
      db.exec('COMMIT');
    } catch(error){db.exec('ROLLBACK');throw error;}
    return {dailyRequestLimit:getSetting('daily_request_limit',100),maxOutputTokens:getSetting('max_output_tokens',2048)};
  });
  app.get('/api/admin/providers',{preHandler:admin},async()=>({localSocketConfigured:!!localProvider,providers:db.prepare("SELECT p.id,p.name,p.endpoint,p.enabled,p.credential_ciphertext<>'' AS has_credential,CASE WHEN l.provider_id IS NULL THEN 'openai-compatible' ELSE 'local-socket' END AS type,COALESCE(o.output_limit_parameter,'max_tokens') AS output_limit_parameter,d.path AS discovery_path,COALESCE(a.mode,'bearer') AS auth_mode,COALESCE(e.epoch,0) AS config_epoch FROM providers p LEFT JOIN provider_options o ON o.provider_id=p.id LEFT JOIN provider_discovery_options d ON d.provider_id=p.id LEFT JOIN provider_auth_options a ON a.provider_id=p.id LEFT JOIN local_providers l ON l.provider_id=p.id LEFT JOIN provider_security_epochs e ON e.provider_id=p.id ORDER BY p.name").all()}));
  app.put('/api/admin/providers/:id/details',{preHandler:admin},async(request,reply)=>{
    if(db.prepare('SELECT provider_id FROM local_providers WHERE provider_id=?').get(request.params.id))return reply.code(409).send({error:'Local provider endpoint is managed by the operator'});
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==2||!Object.hasOwn(body,'name')||!Object.hasOwn(body,'endpoint'))return reply.code(400).send({error:'Invalid provider'});
    let details;try{details=providerDetails(body.name,body.endpoint);}catch(error){return reply.code(400).send({error:error.message});}
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing=db.prepare('SELECT endpoint,enabled FROM providers WHERE id=?').get(request.params.id);
      if(!existing){db.exec('ROLLBACK');return reply.code(404).send({error:'Provider not found'});}
      const enabled=existing.endpoint===details.endpoint?existing.enabled:0;
      db.prepare('UPDATE providers SET name=?,endpoint=?,enabled=? WHERE id=?').run(details.name,details.endpoint,enabled,request.params.id);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`provider.details:${request.params.id}`,Date.now());
      db.exec('COMMIT');return {provider:{id:request.params.id,...details,enabled}};
    } catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/providers/:id/output-limit',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!['max_tokens','max_completion_tokens','none'].includes(body.parameter))return reply.code(400).send({error:'Invalid output limit parameter'});
    db.exec('BEGIN IMMEDIATE');
    try {
      if(!db.prepare('SELECT id FROM providers WHERE id=?').get(request.params.id)){db.exec('ROLLBACK');return reply.code(404).send({error:'Provider not found'});}
      db.prepare('INSERT INTO provider_options(provider_id,output_limit_parameter) VALUES(?,?) ON CONFLICT(provider_id) DO UPDATE SET output_limit_parameter=excluded.output_limit_parameter').run(request.params.id,body.parameter);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`provider.output_limit:${request.params.id}`,Date.now());
      db.exec('COMMIT');return {parameter:body.parameter};
    } catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/providers/:id/authentication',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!['bearer','api-key','x-api-key'].includes(body.mode))return reply.code(400).send({error:'Invalid provider authentication mode'});
    db.exec('BEGIN IMMEDIATE');
    try{
      const provider=db.prepare('SELECT p.id,l.provider_id IS NOT NULL AS is_local,a.mode FROM providers p LEFT JOIN local_providers l ON l.provider_id=p.id LEFT JOIN provider_auth_options a ON a.provider_id=p.id WHERE p.id=?').get(request.params.id);
      if(!provider){db.exec('ROLLBACK');return reply.code(404).send({error:'Provider not found'});}
      if(provider.is_local){db.exec('ROLLBACK');return reply.code(409).send({error:'Local providers do not use cloud credentials'});}
      if((provider.mode??'bearer')!==body.mode)db.prepare('INSERT INTO provider_auth_options(provider_id,mode) VALUES(?,?) ON CONFLICT(provider_id) DO UPDATE SET mode=excluded.mode').run(provider.id,body.mode);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`provider.authentication:${provider.id}`,Date.now());
      db.exec('COMMIT');return {mode:body.mode};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/providers/:id/discovery-path',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!Object.hasOwn(body,'path')||(body.path!==null&&!validDiscoveryPath(body.path)))return reply.code(400).send({error:'Use an absolute path without a query or fragment'});
    db.exec('BEGIN IMMEDIATE');
    try{
      const provider=db.prepare('SELECT p.id,l.provider_id IS NOT NULL AS is_local FROM providers p LEFT JOIN local_providers l ON l.provider_id=p.id WHERE p.id=?').get(request.params.id);
      if(!provider){db.exec('ROLLBACK');return reply.code(404).send({error:'Provider not found'});}
      if(provider.is_local){db.exec('ROLLBACK');return reply.code(409).send({error:'Local discovery path is managed by the operator'});}
      if(body.path===null)db.prepare('DELETE FROM provider_discovery_options WHERE provider_id=?').run(provider.id);
      else db.prepare('INSERT INTO provider_discovery_options(provider_id,path) VALUES(?,?) ON CONFLICT(provider_id) DO UPDATE SET path=excluded.path').run(provider.id,body.path);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`provider.discovery_path:${provider.id}`,Date.now());
      db.exec('COMMIT');return {path:body.path};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/admin/providers/:id/models',{preHandler:admin},async(request,reply)=>{
    db.exec('BEGIN');
    try{
      const user=sessionUser(db,cookies(request.headers.cookie)[sessionCookie]);
      if(!user||user.id!==request.adminUser.id||user.role!=='admin'){db.exec('ROLLBACK');return reply.code(403).send({error:'Administrator access changed'});}
      if(!db.prepare('SELECT id FROM providers WHERE id=?').get(request.params.id)){db.exec('ROLLBACK');return reply.code(404).send({error:'Provider not found'});}
      const models=modelMetadata(db.prepare('SELECT m.id,m.model_id,m.enabled,r.revision AS declaredRevision FROM models m LEFT JOIN model_revisions r ON r.model_id=m.id WHERE m.provider_id=? ORDER BY m.model_id').all(request.params.id));
      db.exec('COMMIT');return {models};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/admin/providers/:id/models/:modelId/context',{preHandler:admin},async(request,reply)=>{
    const model=db.prepare(`SELECT COALESCE(c.max_messages,50) AS maxMessages,COALESCE(c.max_json_chars,100000) AS maxJsonChars,COALESCE(e.epoch,0) AS epoch FROM models m LEFT JOIN model_context_limits c ON c.model_id=m.id LEFT JOIN model_security_epochs e ON e.model_id=m.id WHERE m.id=? AND m.provider_id=?`).get(request.params.modelId,request.params.id);
    if(!model)return reply.code(404).send({error:'Model not found'});return model;
  });
  app.put('/api/admin/providers/:id/models/:modelId/context',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==3||!Number.isInteger(body.maxMessages)||body.maxMessages<1||body.maxMessages>50||!Number.isInteger(body.maxJsonChars)||body.maxJsonChars<256||body.maxJsonChars>100000||!Number.isSafeInteger(body.expectedEpoch)||body.expectedEpoch<0)return reply.code(400).send({error:'Invalid model context limits'});
    db.exec('BEGIN IMMEDIATE');
    try{
      const model=db.prepare(`SELECT COALESCE(c.max_messages,50) AS maxMessages,COALESCE(c.max_json_chars,100000) AS maxJsonChars,COALESCE(e.epoch,0) AS epoch FROM models m LEFT JOIN model_context_limits c ON c.model_id=m.id LEFT JOIN model_security_epochs e ON e.model_id=m.id WHERE m.id=? AND m.provider_id=?`).get(request.params.modelId,request.params.id);
      if(!model){db.exec('ROLLBACK');return reply.code(404).send({error:'Model not found'});}
      if(model.epoch!==body.expectedEpoch){db.exec('ROLLBACK');return reply.code(409).send({error:'Model changed; reload the context limits before saving'});}
      if(model.maxMessages!==body.maxMessages||model.maxJsonChars!==body.maxJsonChars){
        if(body.maxMessages===50&&body.maxJsonChars===100000)db.prepare('DELETE FROM model_context_limits WHERE model_id=?').run(request.params.modelId);
        else db.prepare('INSERT INTO model_context_limits VALUES(?,?,?) ON CONFLICT(model_id) DO UPDATE SET max_messages=excluded.max_messages,max_json_chars=excluded.max_json_chars').run(request.params.modelId,body.maxMessages,body.maxJsonChars);
      }
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`model.context:${request.params.modelId}`,Date.now());
      const epoch=db.prepare('SELECT COALESCE((SELECT epoch FROM model_security_epochs WHERE model_id=?),0) AS epoch').get(request.params.modelId).epoch;
      db.exec('COMMIT');return {maxMessages:body.maxMessages,maxJsonChars:body.maxJsonChars,epoch};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/admin/providers/:id/models/:modelId/replacement',{preHandler:admin},async(request,reply)=>{
    const model=db.prepare('SELECT COALESCE(e.epoch,0) AS epoch,r.revision FROM models m LEFT JOIN model_security_epochs e ON e.model_id=m.id LEFT JOIN model_revisions r ON r.model_id=m.id WHERE m.id=? AND m.provider_id=?').get(request.params.modelId,request.params.id);
    if(!model)return reply.code(404).send({error:'Model not found'});return model;
  });
  app.post('/api/admin/providers/:id/models/:modelId/replacement',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['confirm','expectedEpoch','revision'].includes(key))||body.confirm!==true||!Number.isSafeInteger(body.expectedEpoch)||body.expectedEpoch<0||(body.revision!==undefined&&body.revision!==null&&(typeof body.revision!=='string'||body.revision.length>128||!/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]*$/.test(body.revision))))return reply.code(400).send({error:'Invalid model replacement declaration'});
    db.exec('BEGIN IMMEDIATE');
    try{
      const model=db.prepare('SELECT COALESCE(e.epoch,0) AS epoch FROM models m LEFT JOIN model_security_epochs e ON e.model_id=m.id WHERE m.id=? AND m.provider_id=?').get(request.params.modelId,request.params.id);
      if(!model){db.exec('ROLLBACK');return reply.code(404).send({error:'Model not found'});}
      if(model.epoch!==body.expectedEpoch){db.exec('ROLLBACK');return reply.code(409).send({error:'Model changed; review it and try again'});}
      if(body.revision===null)db.prepare('DELETE FROM model_revisions WHERE model_id=?').run(request.params.modelId);
      else if(body.revision!==undefined)db.prepare('INSERT INTO model_revisions(model_id,revision) VALUES(?,?) ON CONFLICT(model_id) DO UPDATE SET revision=excluded.revision').run(request.params.modelId,body.revision);
      db.prepare('INSERT INTO model_security_epochs(model_id,epoch) VALUES(?,1) ON CONFLICT(model_id) DO UPDATE SET epoch=epoch+1').run(request.params.modelId);
      db.prepare('DELETE FROM model_checks WHERE model_id=?').run(request.params.modelId);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`model.replacement:${request.params.modelId}`,Date.now());
      const epoch=db.prepare('SELECT epoch FROM model_security_epochs WHERE model_id=?').get(request.params.modelId).epoch;
      db.exec('COMMIT');return {epoch};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/admin/providers/:id/models/:modelId/access',{preHandler:admin},async(request,reply)=>{
    db.exec('BEGIN');
    try{
      const model=db.prepare('SELECT COALESCE(e.epoch,0) AS epoch FROM models m LEFT JOIN model_security_epochs e ON e.model_id=m.id WHERE m.id=? AND m.provider_id=?').get(request.params.modelId,request.params.id);
      if(!model){db.exec('ROLLBACK');return reply.code(404).send({error:'Model not found'});}
      const result={restricted:!!db.prepare('SELECT 1 FROM model_restrictions WHERE model_id=?').get(request.params.modelId),userIds:db.prepare('SELECT user_id FROM model_access_grants WHERE model_id=? ORDER BY user_id').all(request.params.modelId).map(row=>row.user_id),epoch:model.epoch};
      db.exec('COMMIT');return result;
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/providers/:id/models/:modelId/access',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==3||!Number.isSafeInteger(body.expectedEpoch)||body.expectedEpoch<0||typeof body.restricted!=='boolean'||!Array.isArray(body.userIds)||body.userIds.length>1000||body.userIds.some(id=>typeof id!=='string'||!id||id.length>128)||new Set(body.userIds).size!==body.userIds.length||(!body.restricted&&body.userIds.length))return reply.code(400).send({error:'Invalid model access policy'});
    db.exec('BEGIN IMMEDIATE');
    try{
      const model=db.prepare('SELECT COALESCE(e.epoch,0) AS epoch FROM models m LEFT JOIN model_security_epochs e ON e.model_id=m.id WHERE m.id=? AND m.provider_id=?').get(request.params.modelId,request.params.id);
      if(!model){db.exec('ROLLBACK');return reply.code(404).send({error:'Model not found'});}
      if(model.epoch!==body.expectedEpoch){db.exec('ROLLBACK');return reply.code(409).send({error:'Model access changed; review the current policy and try again'});}
      const account=db.prepare('SELECT suspended FROM users WHERE id=?');
      for(const id of body.userIds){const row=account.get(id);if(!row||row.suspended){db.exec('ROLLBACK');return reply.code(400).send({error:'Model access requires active accounts'});}}
      const existing=new Set(db.prepare('SELECT user_id FROM model_access_grants WHERE model_id=?').all(request.params.modelId).map(row=>row.user_id)),desired=new Set(body.userIds);
      const remove=db.prepare('DELETE FROM model_access_grants WHERE model_id=? AND user_id=?'),add=db.prepare('INSERT INTO model_access_grants(model_id,user_id) VALUES(?,?)');
      for(const id of existing)if(!desired.has(id))remove.run(request.params.modelId,id);
      for(const id of desired)if(!existing.has(id))add.run(request.params.modelId,id);
      if(body.restricted)db.prepare('INSERT OR IGNORE INTO model_restrictions(model_id) VALUES(?)').run(request.params.modelId);
      else db.prepare('DELETE FROM model_restrictions WHERE model_id=?').run(request.params.modelId);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`model.access:${request.params.modelId}`,Date.now());
      const epoch=db.prepare('SELECT COALESCE((SELECT epoch FROM model_security_epochs WHERE model_id=?),0) AS epoch').get(request.params.modelId).epoch;
      db.exec('COMMIT');return {restricted:body.restricted,userIds:[...body.userIds].sort(),epoch};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.put('/api/admin/providers/:id/models/:modelId/capabilities',{preHandler:admin},async(request,reply)=>{
    const body=request.body,allowed=['chat','vision','tools','embeddings'];
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!Array.isArray(body.declared)||body.declared.length>allowed.length||body.declared.some(value=>!allowed.includes(value))||new Set(body.declared).size!==body.declared.length)return reply.code(400).send({error:'Invalid declared capabilities'});
    db.exec('BEGIN IMMEDIATE');
    try{
      if(!db.prepare('SELECT id FROM models WHERE id=? AND provider_id=?').get(request.params.modelId,request.params.id)){db.exec('ROLLBACK');return reply.code(404).send({error:'Model not found'});}
      db.prepare('DELETE FROM model_capabilities WHERE model_id=?').run(request.params.modelId);
      const insert=db.prepare('INSERT INTO model_capabilities(model_id,capability) VALUES(?,?)');for(const capability of body.declared)insert.run(request.params.modelId,capability);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`model.capabilities:${request.params.modelId}`,Date.now());
      db.exec('COMMIT');return {capabilities:{declared:[...body.declared].sort(),verified:[]}};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.post('/api/admin/providers/:id/models/:modelId/check',{preHandler:admin},async(request,reply)=>{
    if(!request.body||typeof request.body!=='object'||Array.isArray(request.body)||Object.keys(request.body).length!==1||request.body.confirm!==true)return reply.code(400).send({error:'Confirmation is required'});
    const config=checkConfiguration(request.params.modelId),token=cookies(request.headers.cookie)[sessionCookie];
    if(!config||config.provider_id!==request.params.id)return reply.code(404).send({error:'Model not found'});
    if(!config.model_enabled||!config.provider_enabled||(config.is_local&&!localProvider))return reply.code(503).send({error:'Model or provider is disabled or unavailable'});
    if(config.output_limit_parameter==='none')return reply.code(400).send({error:'Configure an output limit before testing this provider'});
    let credential;if(!config.is_local&&config.credential_ciphertext)try{credential=decryptCredential(config.credential_ciphertext,config.provider_id);}catch{return reply.code(503).send({error:'Provider credential is unavailable'});}
    const retry=consumeAuthAttempt(db,'provider-model-check',request.adminUser.id);
    if(retry)return reply.header('retry-after',String(retry)).code(429).send({error:'Too many model checks; try again later'});
    const lease=config.is_local?acquireLocalLease(db):acquireProviderAdminLease(db);if(!lease)return reply.code(429).send({error:'Too many provider requests in progress'});
    const policy=checkPolicy(),controller=new AbortController(),detach=cancelOnDisconnect(reply,controller),deadline=setTimeout(()=>controller.abort(),15000),fingerprint=checkFingerprint(config,policy),runId=randomUUID();
    const getRoleEpoch=()=>db.prepare('SELECT COALESCE((SELECT epoch FROM admin_role_epochs WHERE user_id=?),0) AS epoch').get(request.adminUser.id).epoch,roleEpoch=getRoleEpoch();
    const stillAuthorized=()=>{const user=sessionUser(db,token),current=checkConfiguration(config.id);return !controller.signal.aborted&&!!user&&user.id===request.adminUser.id&&user.role==='admin'&&getRoleEpoch()===roleEpoch&&!!current&&!!current.model_enabled&&!!current.provider_enabled&&current.epoch===config.epoch&&current.provider_epoch===config.provider_epoch&&checkFingerprint(current)===fingerprint;};
    const watch=setInterval(()=>{try{if(stillAuthorized())return;}catch{}controller.abort();},1000);watch.unref();
    let checkStarted=false;const auditOutcome=outcome=>db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`model.check_${outcome}:${config.id}:${runId}`,Date.now());
    try{
      const day=new Date().toISOString().slice(0,10);
      db.exec('BEGIN IMMEDIATE');
      try{
        if(!stillAuthorized()){db.exec('ROLLBACK');return reply.code(403).send({error:'Administrator or provider access changed'});}
        const usage=db.prepare("INSERT INTO usage_daily(user_id,day,requests) VALUES(?,?,1) ON CONFLICT(user_id,day) DO UPDATE SET requests=requests+1 WHERE requests<COALESCE((SELECT daily_request_limit FROM user_quotas WHERE user_id=excluded.user_id),(SELECT CAST(value AS INTEGER) FROM settings WHERE key='daily_request_limit'),100) RETURNING requests").get(request.adminUser.id,day);
        if(!usage){db.exec('ROLLBACK');return reply.code(429).send({error:'Daily request limit reached'});}
        db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`model.check:${config.id}:${runId}`,Date.now());
        db.prepare('DELETE FROM model_checks WHERE model_id=?').run(config.id);
        db.prepare('INSERT INTO model_check_runs(model_id,run_id) VALUES(?,?) ON CONFLICT(model_id) DO UPDATE SET run_id=excluded.run_id').run(config.id,runId);
        db.exec('COMMIT');checkStarted=true;
      }catch(error){db.exec('ROLLBACK');throw error;}
      await (config.is_local?localProvider:inferenceProvider).check({endpoint:config.endpoint,credential,authMode:config.auth_mode,model:config.model_id,messages:[{role:'user',content:'Reply with the word READY.'}],outputLimitParameter:config.output_limit_parameter,maxOutputTokens:Math.min(64,policy.maxTokens),signal:controller.signal});
      db.exec('BEGIN IMMEDIATE');
      try{
        if(!stillAuthorized()){auditOutcome('incomplete');db.exec('COMMIT');return reply.code(403).send({error:'Administrator or provider access changed'});}
        if(db.prepare('SELECT run_id FROM model_check_runs WHERE model_id=?').get(config.id)?.run_id!==runId){auditOutcome('superseded');db.exec('COMMIT');return reply.code(409).send({error:'A newer model check started; this result was not recorded'});}
        const checkedAt=Date.now();db.prepare('INSERT INTO model_checks(model_id,config_hash,checked_at) VALUES(?,?,?) ON CONFLICT(model_id) DO UPDATE SET config_hash=excluded.config_hash,checked_at=excluded.checked_at').run(config.id,fingerprint,checkedAt);
        auditOutcome('passed');db.exec('COMMIT');return {status:'ok',capability:'streaming_chat',checkedAt};
      }catch(error){db.exec('ROLLBACK');throw error;}
    }catch(error){if(checkStarted)try{auditOutcome('incomplete');}catch{}return reply.code(502).send({error:'Model check failed; review provider settings and try again',code:providerErrorCode(error)});}
    finally{clearTimeout(deadline);clearInterval(watch);detach();controller.abort();(config.is_local?releaseLocalLease:releaseProviderAdminLease)(db,lease);}
  });
  app.post('/api/admin/providers/:id/discover',{preHandler:admin},async(request,reply)=>{
    const body=request.body??{};
    if(typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['after','expectedEpoch'].includes(key))||(Object.hasOwn(body,'after')?(!validModelId(body.after)||body.after!==body.after.trim()||!Number.isSafeInteger(body.expectedEpoch)||body.expectedEpoch<0):Object.hasOwn(body,'expectedEpoch')))return reply.code(400).send({error:'Invalid discovery request'});
    const getProvider=()=>db.prepare("SELECT p.id,p.enabled,p.endpoint,p.credential_ciphertext,l.provider_id IS NOT NULL AS is_local,d.path AS discovery_path,COALESCE(a.mode,'bearer') AS auth_mode,COALESCE(e.epoch,0) AS epoch FROM providers p LEFT JOIN local_providers l ON l.provider_id=p.id LEFT JOIN provider_discovery_options d ON d.provider_id=p.id LEFT JOIN provider_auth_options a ON a.provider_id=p.id LEFT JOIN provider_security_epochs e ON e.provider_id=p.id WHERE p.id=?").get(request.params.id);
    const provider=getProvider();
    if(!provider)return reply.code(404).send({error:'Provider not found'});
    if(!provider.enabled||(provider.is_local&&!localTransport))return reply.code(503).send({error:'Provider is disabled or not configured'});
    if(body.after!==undefined&&(provider.is_local||provider.epoch!==body.expectedEpoch))return reply.code(provider.is_local?400:409).send({error:provider.is_local?'Local discovery pagination is unavailable':'Provider changed; discover models again'});
    let endpoint,credential;
    if(!provider.is_local){
      try{endpoint=inferenceProvider.discoveryEndpoint(provider.endpoint,provider.discovery_path);}catch{return reply.code(400).send({error:'Provider endpoint is invalid'});}
      if(!endpoint)return reply.code(501).send({error:'Discovery is not supported for this endpoint; add models manually'});
      try{if(provider.credential_ciphertext)credential=decryptCredential(provider.credential_ciphertext,provider.id);}catch{return reply.code(503).send({error:'Provider credential is unavailable'});}
    }
    const retry=consumeAuthAttempt(db,'provider-model-discovery',request.adminUser.id);
    if(retry)return reply.header('retry-after',String(retry)).code(429).send({error:'Too many discovery requests; try again later'});
    const lease=provider.is_local?acquireLocalLease(db):acquireProviderAdminLease(db);if(!lease)return reply.code(429).send({error:'Too many provider requests in progress'});
    const controller=new AbortController(),detach=cancelOnDisconnect(reply,controller),token=cookies(request.headers.cookie)[sessionCookie],deadline=setTimeout(()=>controller.abort(),15000);
    const getRoleEpoch=()=>db.prepare('SELECT COALESCE((SELECT epoch FROM admin_role_epochs WHERE user_id=?),0) AS epoch').get(request.adminUser.id).epoch,roleEpoch=getRoleEpoch();
    const stillAuthorized=()=>{const user=sessionUser(db,token),current=getProvider();return user?.id===request.adminUser.id&&user.role==='admin'&&getRoleEpoch()===roleEpoch&&current?.enabled&&current.epoch===provider.epoch;};
    const watch=setInterval(()=>{try{if(stillAuthorized())return;}catch{}controller.abort();},1000);watch.unref();
    try{
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`provider.discover:${provider.id}`,Date.now());
      const page=provider.is_local?await localProvider.discover({signal:controller.signal}):await inferenceProvider.discover({endpoint:provider.endpoint,credential,authMode:provider.auth_mode,discoveryPath:provider.discovery_path,signal:controller.signal,...(body.after!==undefined?{after:body.after}:{})});
      if(controller.signal.aborted||!stillAuthorized())return reply.code(403).send({error:'Administrator or provider access changed'});
      return {...page,configEpoch:provider.epoch};
    }catch(error){let authorized=false;try{authorized=stillAuthorized();}catch{}if(!authorized)return reply.code(403).send({error:'Administrator or provider access changed'});return reply.code(502).send({error:'Model discovery failed; add models manually',code:providerErrorCode(error)});}
    finally{clearTimeout(deadline);clearInterval(watch);detach();controller.abort();(provider.is_local?releaseLocalLease:releaseProviderAdminLease)(db,lease);}
  });
  app.post('/api/admin/providers/:id/models',{preHandler:admin},async(request,reply)=>{
    const model=request.body?.model;
    if(!validModelId(model)) return reply.code(400).send({error:'Invalid model ID; use valid Unicode, up to 200 UTF-16 code units, without control characters'});
    if(!db.prepare('SELECT id FROM providers WHERE id=?').get(request.params.id)) return reply.code(404).send({error:'Provider not found'});
    const id=randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      if(db.prepare('SELECT id FROM models WHERE provider_id=? AND model_id=?').get(request.params.id,model.trim())) {db.exec('ROLLBACK');return reply.code(409).send({error:'Model already exists for this provider'});}
      db.prepare('INSERT INTO models(id,provider_id,model_id,enabled) VALUES(?,?,?,1)').run(id,request.params.id,model.trim());
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`model.create:${id}`,Date.now());
      db.exec('COMMIT');
    } catch(error){db.exec('ROLLBACK');throw error;}
    return reply.code(201).send({model:{id,provider_id:request.params.id,model_id:model.trim(),enabled:1}});
  });
  app.patch('/api/admin/providers/:id/models/:modelId',{preHandler:admin},async(request,reply)=>{
    if(typeof request.body?.enabled!=='boolean'||Object.keys(request.body).length!==1) return reply.code(400).send({error:'Invalid update'});
    db.exec('BEGIN IMMEDIATE');
    try {
      const result=db.prepare('UPDATE models SET enabled=? WHERE id=? AND provider_id=?').run(Number(request.body.enabled),request.params.modelId,request.params.id);
      if(!result.changes){db.exec('ROLLBACK');return reply.code(404).send({error:'Model not found'});}
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`model.update:${request.params.modelId}`,Date.now());
      db.exec('COMMIT');
      return {enabled:request.body.enabled};
    } catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.delete('/api/admin/providers/:id/models/:modelId',{preHandler:admin},async(request,reply)=>{
    db.exec('BEGIN IMMEDIATE');
    try{
      const model=db.prepare('SELECT enabled FROM models WHERE id=? AND provider_id=?').get(request.params.modelId,request.params.id);
      if(!model){db.exec('ROLLBACK');return reply.code(404).send({error:'Model not found'});}
      if(model.enabled){db.exec('ROLLBACK');return reply.code(409).send({error:'Disable the model before removing it'});}
      db.prepare('DELETE FROM models WHERE id=? AND provider_id=?').run(request.params.modelId,request.params.id);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`model.delete:${request.params.modelId}`,Date.now());
      db.exec('COMMIT');return reply.code(204).send();
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.patch('/api/admin/providers/:id',{preHandler:admin},async(request,reply)=>{
    if(typeof request.body?.enabled!=='boolean'||Object.keys(request.body).length!==1) return reply.code(400).send({error:'Invalid update'});
    db.exec('BEGIN IMMEDIATE');
    try {
      const result=db.prepare('UPDATE providers SET enabled=? WHERE id=?').run(Number(request.body.enabled),request.params.id);
      if(!result.changes){db.exec('ROLLBACK');return reply.code(404).send({error:'Provider not found'});}
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`provider.${request.body.enabled?'enable':'disable'}:${request.params.id}`,Date.now());
      db.exec('COMMIT');return {enabled:request.body.enabled};
    } catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.delete('/api/admin/providers/:id',{preHandler:admin},async(request,reply)=>{
    db.exec('BEGIN IMMEDIATE');
    try{
      const provider=db.prepare('SELECT enabled FROM providers WHERE id=?').get(request.params.id);
      if(!provider){db.exec('ROLLBACK');return reply.code(404).send({error:'Provider not found'});}
      if(provider.enabled){db.exec('ROLLBACK');return reply.code(409).send({error:'Disable the provider before removing it'});}
      if(db.prepare('SELECT 1 FROM models WHERE provider_id=? LIMIT 1').get(request.params.id)){db.exec('ROLLBACK');return reply.code(409).send({error:'Remove the provider’s models before removing it'});}
      db.prepare('DELETE FROM providers WHERE id=?').run(request.params.id);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`provider.delete:${request.params.id}`,Date.now());
      db.exec('COMMIT');return reply.code(204).send();
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/models',async(request,reply)=>{
    db.exec('BEGIN');
    try{
      const user=sessionUser(db,cookies(request.headers.cookie)[sessionCookie]);
      if(!user){db.exec('ROLLBACK');return reply.code(401).send({error:'Authentication required'});}
      const rows=db.prepare(`SELECT m.id,m.model_id,p.name AS provider,r.revision AS declaredRevision,l.provider_id IS NOT NULL AS isLocal,COALESCE(c.max_messages,50) AS maxMessages,COALESCE(c.max_json_chars,100000) AS maxJsonChars FROM models m JOIN providers p ON p.id=m.provider_id LEFT JOIN model_revisions r ON r.model_id=m.id LEFT JOIN local_providers l ON l.provider_id=p.id LEFT JOIN model_context_limits c ON c.model_id=m.id WHERE m.enabled=1 AND p.enabled=1 AND (l.provider_id IS NULL OR ?=1) AND ${modelAccessSql} ORDER BY p.name,m.model_id`).all(Number(!!localProvider),user.id);
      const models=modelMetadata(rows.map(({isLocal,...row})=>({...row,maxJsonBytes:isLocal?maxLocalMessagesBytes(row.model_id):null})));
      db.exec('COMMIT');return {models};
    }catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.get('/api/usage',async(request,reply)=>{
    const user=sessionUser(db,cookies(request.headers.cookie)[sessionCookie]);
    if(!user)return reply.code(401).send({error:'Authentication required'});
    const now=new Date(),day=now.toISOString().slice(0,10);
    const used=db.prepare('SELECT requests FROM usage_daily WHERE user_id=? AND day=?').get(user.id,day)?.requests??0;
    const limit=db.prepare('SELECT daily_request_limit FROM user_quotas WHERE user_id=?').get(user.id)?.daily_request_limit??getSetting('daily_request_limit',100);
    const resetsAt=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()+1)).toISOString();
    const mcpUsed=db.prepare('SELECT calls FROM mcp_usage WHERE user_id=? AND day=?').get(user.id,day)?.calls??0;
    return {used,limit,resetsAt,mcpUsed,mcpLimit:MCP_DAILY_LIMIT};
  });
  app.get('/api/memory/embedding-models',async(request,reply)=>{
    reply.header('cache-control','no-store');
    const user=sessionUser(db,cookies(request.headers.cookie)[sessionCookie]);
    if(!user)return reply.code(401).send({error:'Authentication required'});
    if(!enableLocalEmbeddings||!localTransport)return {models:[]};
    return {models:db.prepare(`SELECT m.id,m.model_id,p.name AS provider,r.revision AS declaredRevision,COALESCE(e.epoch,0) AS epoch FROM models m JOIN providers p ON p.id=m.provider_id JOIN local_providers l ON l.provider_id=p.id JOIN model_capabilities c ON c.model_id=m.id AND c.capability='embeddings' LEFT JOIN model_revisions r ON r.model_id=m.id LEFT JOIN model_security_epochs e ON e.model_id=m.id WHERE m.enabled=1 AND p.enabled=1 AND ${modelAccessSql} ORDER BY p.name,m.model_id`).all(user.id)};
  });
  app.post('/api/memory/embeddings',async(request,reply)=>{
    reply.header('cache-control','no-store');
    const token=cookies(request.headers.cookie)[sessionCookie],user=sessionUser(db,token);
    if(!user)return reply.code(401).send({error:'Authentication required'});
    if(request.headers['x-watcher-request']!=='1')return reply.code(403).send({error:'Request header required'});
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['model','text','confirm','expectedEpoch'].includes(k))||body.confirm!==true||typeof body.model!=='string'||typeof body.text!=='string'||!body.text||body.text.length>16000||(body.expectedEpoch!==undefined&&(!Number.isSafeInteger(body.expectedEpoch)||body.expectedEpoch<0)))return reply.code(400).send({error:'Invalid embedding request'});
    if(!enableLocalEmbeddings||!localTransport)return reply.code(503).send({error:'Local embeddings are not configured'});
    const selection=()=>db.prepare(`SELECT m.model_id,m.provider_id,COALESCE(e.epoch,0) AS epoch FROM models m JOIN providers p ON p.id=m.provider_id JOIN local_providers l ON l.provider_id=p.id JOIN model_capabilities c ON c.model_id=m.id AND c.capability='embeddings' LEFT JOIN model_security_epochs e ON e.model_id=m.id WHERE m.id=? AND m.enabled=1 AND p.enabled=1 AND ${modelAccessSql}`).get(body.model,user.id);
    const selected=selection();if(!selected)return reply.code(404).send({error:'Embedding model unavailable'});
    if(body.expectedEpoch!==undefined&&body.expectedEpoch!==selected.epoch)return reply.code(409).send({error:'Embedding model changed; reload models and rebuild the index'});
    const day=new Date().toISOString().slice(0,10),usage=db.prepare("INSERT INTO usage_daily(user_id,day,requests) VALUES(?,?,1) ON CONFLICT(user_id,day) DO UPDATE SET requests=requests+1 WHERE requests<COALESCE((SELECT daily_request_limit FROM user_quotas WHERE user_id=excluded.user_id),(SELECT CAST(value AS INTEGER) FROM settings WHERE key='daily_request_limit'),100) RETURNING requests").get(user.id,day);
    if(!usage)return reply.code(429).send({error:'Daily request limit reached'});
    const lease=acquireLocalLease(db);if(!lease)return reply.code(429).send({error:'Too many local inference requests in progress; this attempt counted toward your daily limit'});
    const controller=new AbortController(),detach=cancelOnDisconnect(reply,controller);
    const authorized=()=>{const current=selection();return sessionUser(db,token)?.id===user.id&&current?.provider_id===selected.provider_id&&current?.model_id===selected.model_id&&current?.epoch===selected.epoch;};
    const timer=setInterval(()=>{try{if(authorized())return;}catch{}controller.abort();},1000);timer.unref();
    try{
      if(!authorized())return reply.code(409).send({error:'Embedding model changed; reload models and rebuild the index'});
      const embedding=await localTransport.embed({model:selected.model_id,input:body.text,signal:controller.signal});
      if(!authorized()||controller.signal.aborted)return reply.code(403).send({error:'Session or model access changed'});
      return {embedding,epoch:selected.epoch};
    }catch{return reply.code(502).send({error:'Local embedding request failed'});}
    finally{clearInterval(timer);detach();releaseLocalLease(db,lease);}
  });
  app.post('/api/chat/completions',async(request,reply)=>{
    const token=cookies(request.headers.cookie)[sessionCookie],user=sessionUser(db,token);
    if(!user) return reply.code(401).send({error:'Authentication required'});
    if(request.headers['x-watcher-request']!=='1') return reply.code(403).send({error:'Request header required'});
    const {model,messages}=request.body||{};
    if(typeof model!=='string'||!Array.isArray(messages)||messages.length<1||messages.length>50||messages.some(m=>!m||!['system','user','assistant'].includes(m.role)||typeof m.content!=='string'||m.content.length>16000||Object.keys(m).some(k=>!['role','content'].includes(k)))||JSON.stringify(messages).length>100000) return reply.code(400).send({error:'Invalid messages'});
    const selected=db.prepare(`SELECT m.model_id,p.id,p.endpoint,p.credential_ciphertext,l.provider_id IS NOT NULL AS is_local,COALESCE(o.output_limit_parameter,'max_tokens') AS output_limit_parameter,COALESCE(a.mode,'bearer') AS auth_mode,COALESCE(c.max_messages,50) AS max_messages,COALESCE(c.max_json_chars,100000) AS max_json_chars,COALESCE(e.epoch,0) AS epoch,COALESCE(pe.epoch,0) AS provider_epoch FROM models m JOIN providers p ON p.id=m.provider_id LEFT JOIN provider_options o ON o.provider_id=p.id LEFT JOIN local_providers l ON l.provider_id=p.id LEFT JOIN provider_auth_options a ON a.provider_id=p.id LEFT JOIN model_context_limits c ON c.model_id=m.id LEFT JOIN model_security_epochs e ON e.model_id=m.id LEFT JOIN provider_security_epochs pe ON pe.provider_id=p.id WHERE m.id=? AND m.enabled=1 AND p.enabled=1 AND ${modelAccessSql}`).get(model,user.id);
    if(!selected) return reply.code(404).send({error:'Model unavailable'});
    if(messages.length>selected.max_messages||JSON.stringify(messages).length>selected.max_json_chars)return reply.code(400).send({error:'Model context limit exceeded; refresh models and reduce the request'});
    const maxOutputTokens=getSetting('max_output_tokens',2048);
    if(selected.is_local&&Buffer.byteLength(JSON.stringify(formatChatRequest({model:selected.model_id,messages,outputLimitParameter:selected.output_limit_parameter,maxOutputTokens})))>MAX_LOCAL_REQUEST_BYTES)return reply.code(400).send({error:'Local model request exceeds the byte limit; reduce the request'});
    let credential;
    if(selected.is_local){if(!localProvider)return reply.code(503).send({error:'Local inference is not configured by the operator'});}
    else try {if(selected.credential_ciphertext)credential=decryptCredential(selected.credential_ciphertext,selected.id);} catch {return reply.code(503).send({error:'Provider unavailable'});}
    const day=new Date().toISOString().slice(0,10);
    const usage=db.prepare("INSERT INTO usage_daily(user_id,day,requests) VALUES(?,?,1) ON CONFLICT(user_id,day) DO UPDATE SET requests=requests+1 WHERE requests<COALESCE((SELECT daily_request_limit FROM user_quotas WHERE user_id=excluded.user_id),(SELECT CAST(value AS INTEGER) FROM settings WHERE key='daily_request_limit'),100) RETURNING requests").get(user.id,day);
    if(!usage) return reply.code(429).send({error:'Daily request limit reached'});
    const localLease=selected.is_local?acquireLocalLease(db):null;
    if(selected.is_local&&!localLease)return reply.code(429).send({error:'Too many local inference requests in progress; this attempt counted toward your daily limit'});
    const cloudLease=selected.is_local?null:acquireCloudChatLease(db);
    if(!selected.is_local&&!cloudLease)return reply.code(429).send({error:'Too many cloud chat requests in progress; this attempt counted toward your daily limit'});
    const controller=new AbortController();
    const cancel=()=>{if(!reply.raw.writableFinished) controller.abort();};
    reply.raw.once('close',cancel);
    let upstream,bounded;
    const checkSession=()=>{
      let active=false;
      try{
        const current=db.prepare(`SELECT p.endpoint,p.credential_ciphertext,l.provider_id IS NOT NULL AS is_local,COALESCE(e.epoch,0) AS epoch,COALESCE(pe.epoch,0) AS provider_epoch FROM models m JOIN providers p ON p.id=m.provider_id LEFT JOIN local_providers l ON l.provider_id=p.id LEFT JOIN provider_auth_options a ON a.provider_id=p.id LEFT JOIN model_security_epochs e ON e.model_id=m.id LEFT JOIN provider_security_epochs pe ON pe.provider_id=p.id WHERE m.id=? AND m.enabled=1 AND p.enabled=1 AND ${modelAccessSql}`).get(model,user.id);
        active=sessionUser(db,token)?.id===user.id&&!!current&&current.endpoint===selected.endpoint&&current.credential_ciphertext===selected.credential_ciphertext&&current.is_local===selected.is_local&&current.epoch===selected.epoch&&current.provider_epoch===selected.provider_epoch;
      }catch{}
      if(!active){controller.abort();upstream?.destroy();bounded?.destroy(new Error('Session or provider access changed'));}
    };
    const timer=setInterval(checkSession,1000);timer.unref();
    let cleaned=false;
    const cleanup=()=>{if(cleaned)return;cleaned=true;clearInterval(timer);reply.raw.removeListener('close',cancel);if(localLease)releaseLocalLease(db,localLease);if(cloudLease)releaseCloudChatLease(db,cloudLease);};
    checkSession();
    if(controller.signal.aborted){cleanup();return reply.code(403).send({error:'Session or model access changed'});}
    try {upstream=await (selected.is_local?localProvider:inferenceProvider).stream({endpoint:selected.endpoint,credential,authMode:selected.auth_mode,model:selected.model_id,messages,outputLimitParameter:selected.output_limit_parameter,maxOutputTokens,signal:controller.signal});} catch(error) {cleanup();return reply.code(502).send({error:'Provider request failed',code:providerErrorCode(error)});}
    checkSession();
    if(controller.signal.aborted){upstream.destroy();cleanup();return reply.code(401).send({error:'Session unavailable'});}
    let bytes=0;
    bounded=new Transform({transform(chunk,_encoding,done){bytes+=chunk.length;if(bytes>2*1024*1024){controller.abort();done(new Error('Response limit exceeded'));}else done(null,chunk);}});
    upstream.on('error',error=>bounded.destroy(error));
    // A transport can close without an end or error; piping alone would leave
    // the response and any local-inference lease open indefinitely.
    const prematureClose=()=>{if(!upstream.readableEnded)bounded.destroy(new Error('Provider stream closed unexpectedly'));};
    upstream.once('close',prematureClose);
    bounded.on('close',()=>{upstream.removeListener('close',prematureClose);cleanup();controller.abort();upstream.destroy();});
    reply.header('content-type','text/event-stream; charset=utf-8').header('cache-control','no-store');
    const response=reply.send(upstream.pipe(bounded));
    if(upstream.destroyed&&!upstream.readableEnded)queueMicrotask(prematureClose);
    return response;
  });
  app.post('/api/admin/providers',{preHandler:admin},async(request,reply)=>{
    if(request.body?.type==='local-socket'){
      let details;try{details=validateLocalDetails(request.body);}catch{return reply.code(400).send({error:'Invalid local provider'});}
      if(!localProvider)return reply.code(503).send({error:'Local inference is not configured by the operator'});
      const id=randomUUID(),name=details.name;
      db.exec('BEGIN IMMEDIATE');
      try{db.prepare('INSERT INTO providers(id,name,endpoint,credential_ciphertext,enabled) VALUES(?,?,?,?,0)').run(id,name,'local-socket','');db.prepare('INSERT INTO local_providers(provider_id) VALUES(?)').run(id);db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`provider.create:${id}`,Date.now());db.exec('COMMIT');}
      catch(error){db.exec('ROLLBACK');throw error;}
      return reply.code(201).send({provider:{id,name,endpoint:'local-socket',type:'local-socket',enabled:0}});
    }
    if(request.body?.type!==undefined&&request.body.type!=='openai-compatible')return reply.code(400).send({error:'Invalid provider type'});
    const {name,endpoint,credential}=request.body||{};
    if(credential!==undefined&&credential!==null&&(!validHeaderCredential(credential)))return reply.code(400).send({error:'Invalid provider'});
    let details;try{details=providerDetails(name,endpoint);}catch(error){return reply.code(400).send({error:error.message});}
    const id=randomUUID();
    let ciphertext='';
    if(credential!=null)try {ciphertext=encryptCredential(credential,id);} catch {return reply.code(503).send({error:'Credential encryption is not configured'});}
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO providers(id,name,endpoint,credential_ciphertext,enabled) VALUES(?,?,?,?,0)').run(id,details.name,details.endpoint,ciphertext);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`provider.create:${id}`,Date.now());
      db.exec('COMMIT');
    } catch(error){db.exec('ROLLBACK');throw error;}
    return reply.code(201).send({provider:{id,...details,enabled:0}});
  });
  app.put('/api/admin/providers/:id/credential',{preHandler:admin},async(request,reply)=>{
    if(db.prepare('SELECT provider_id FROM local_providers WHERE provider_id=?').get(request.params.id))return reply.code(409).send({error:'Local providers do not use credentials'});
    const body=request.body,credential=body?.credential;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!Object.hasOwn(body,'credential')||(credential!==null&&(!validHeaderCredential(credential))))return reply.code(400).send({error:'Invalid credential'});
    const provider=db.prepare('SELECT id FROM providers WHERE id=?').get(request.params.id);
    if(!provider) return reply.code(404).send({error:'Provider not found'});
    let ciphertext='';
    if(credential!==null)try {ciphertext=encryptCredential(credential,provider.id);} catch {return reply.code(503).send({error:'Credential encryption is not configured'});}
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE providers SET credential_ciphertext=? WHERE id=?').run(ciphertext,provider.id);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`provider.credential:${provider.id}`,Date.now());
      db.exec('COMMIT');
    } catch(error){db.exec('ROLLBACK');throw error;}
    return reply.code(204).send();
  });
  app.post('/api/admin/users',{preHandler:admin},async(request,reply)=>{
    const {username,password,role='user'}=request.body||{};
    if(typeof username!=='string'||! /^[a-zA-Z0-9_.-]{3,64}$/.test(username)||!validNewPassword(password)||!['user','admin'].includes(role)) return reply.code(400).send({error:'Invalid account'});
    const user={id:randomUUID(),username:username.toLowerCase(),role},hash=await passwordHasher(password);
    db.exec('BEGIN IMMEDIATE');
    try {
      const current=sessionUser(db,cookies(request.headers.cookie)[sessionCookie]);
      if(!current||current.id!==request.adminUser.id||current.role!=='admin'){db.exec('ROLLBACK');return reply.code(403).send({error:'Administrator required'});}
      db.prepare('INSERT INTO users(id,username,password_hash,role) VALUES(?,?,?,?)').run(user.id,user.username,hash,role);
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`user.create:${user.id}`,Date.now());
      db.exec('COMMIT');
      return reply.code(201).send({user});
    } catch(error) {
      db.exec('ROLLBACK');
      if(error.code==='ERR_SQLITE_ERROR' && String(error.message).includes('UNIQUE constraint failed')) return reply.code(409).send({error:'Username already exists'});
      throw error;
    }
  });
  app.patch('/api/admin/users/:id',{preHandler:admin},async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['role','suspended'].includes(key))||(!Object.hasOwn(body,'role')&&!Object.hasOwn(body,'suspended'))||(Object.hasOwn(body,'role')&&!['user','admin'].includes(body.role))||(Object.hasOwn(body,'suspended')&&typeof body.suspended!=='boolean')) return reply.code(400).send({error:'Invalid update'});
    db.exec('BEGIN IMMEDIATE');
    try {
      const user=db.prepare('SELECT id,username,role,suspended FROM users WHERE id=?').get(request.params.id);
      if(!user){db.exec('ROLLBACK');return reply.code(404).send({error:'User not found'});}
      const role=body.role??user.role, suspended=body.suspended===undefined?user.suspended:Number(body.suspended);
      if(user.role==='admin'&&!user.suspended&&(role!=='admin'||suspended)) {
        const count=db.prepare("SELECT count(*) AS count FROM users WHERE role='admin' AND suspended=0").get().count;
        if(count<=1){db.exec('ROLLBACK');return reply.code(409).send({error:'At least one active administrator is required'});}
      }
      db.prepare('UPDATE users SET role=?,suspended=? WHERE id=?').run(role,suspended,user.id);
      if(suspended){db.prepare('INSERT INTO auth_epochs(user_id,epoch) VALUES(?,1) ON CONFLICT(user_id) DO UPDATE SET epoch=epoch+1').run(user.id);db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);revokeAllConnectorGrants(db,user.id);db.prepare('DELETE FROM mcp_grants WHERE user_id=?').run(user.id);db.prepare('DELETE FROM model_access_grants WHERE user_id=?').run(user.id);}
      db.prepare('INSERT INTO audit_logs(actor_id,action,created_at) VALUES(?,?,?)').run(request.adminUser.id,`user.update:${user.id}`,Date.now());
      db.exec('COMMIT');
      return {user:{id:user.id,username:user.username,role,suspended}};
    } catch(error){db.exec('ROLLBACK');throw error;}
  });
  app.addHook('onClose',async()=>db.close());
  return app;
}

if(import.meta.url===new URL(process.argv[1],`file://${process.cwd()}/`).href) {
  const app=buildApp();
  await app.listen({host:process.env.HOST||'127.0.0.1',port:Number(process.env.PORT||3000)});
}
