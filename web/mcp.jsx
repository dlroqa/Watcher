import React,{useEffect,useState} from 'react';

async function call(path,method='GET'){
  const response=await fetch(path,{method,headers:method==='GET'?{}:{'content-type':'application/json','x-watcher-request':'1'},...(method==='GET'?{}:{body:'{}'})});
  if(!response.ok){const result=await response.json().catch(()=>({}));throw new Error(result.error||'Request failed');}
  return response.json();
}
export default function Mcp({onBack}){
  const [connections,setConnections]=useState([]),[tools,setTools]=useState({}),[error,setError]=useState(''),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true);
  useEffect(()=>{let active=true;call('/api/mcp-connections').then(result=>{if(active)setConnections(result.connections);}).catch(e=>{if(active)setError(e.message);}).finally(()=>{if(active)setLoading(false);});return()=>{active=false;};},[]);
  async function discover(connection){setBusy(true);setError('');try{const result=await call(`/api/mcp-connections/${connection.id}/tools`,'POST');setTools(previous=>({...previous,[connection.id]:result.tools}));}catch(e){setError(e.message);}finally{setBusy(false);}}
  return <main className="admin-page"><div className="admin-shell"><button className="back" onClick={onBack} disabled={busy}>← Back to chat</button><h1>MCP connections</h1><p className="muted">Discover tools on connections an administrator has shared with your account. Running tools is not available yet.</p>{error&&<p className="error" role="alert">{error}</p>}{loading&&<p>Loading connections…</p>}{!loading&&!connections.length&&<p>No connections are available to your account.</p>}{connections.map(connection=><section className="admin-card quota" key={connection.id}><h2>{connection.name}</h2><button disabled={busy} onClick={()=>discover(connection)}>Discover tools</button>{tools[connection.id]&&<p>Available tools: {tools[connection.id].length?tools[connection.id].map(tool=>tool.name).join(', '):'none'}</p>}</section>)}</div></main>;
}
