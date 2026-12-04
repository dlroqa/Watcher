import Fastify from 'fastify';
import {openDatabase} from './database.mjs';
const db=openDatabase(process.env.WATCHER_DB_PATH || './data/watcher.sqlite');
const app=Fastify({logger:false,bodyLimit:1048576});
app.get('/api/health',async()=>({status:'ok',stage:'pre-alpha',schema:db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version}));
app.addHook('onClose',async()=>db.close());
await app.listen({host:process.env.HOST||'127.0.0.1',port:Number(process.env.PORT||3000)});
