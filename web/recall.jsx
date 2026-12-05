import React,{useState} from 'react';
import {searchChats} from './search.js';

export default function Recall({chats,onBack,onUseExcerpt}){
  const [query,setQuery]=useState(''),[error,setError]=useState('');
  const terms=query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const matches=terms.length?searchChats(chats,query).slice(0,30):[];
  function excerpt(chat){
    const messages=chat.messages||[];
    const matched=messages.find(message=>terms.some(term=>(message.content||'').toLocaleLowerCase().includes(term)));
    return matched||messages[0];
  }
  function add(chat){
    const message=excerpt(chat);if(!message)return;
    const content=message.content||'',truncated=content.length>1200;
    const text=`Conversation excerpt from ${chat.title||'Untitled conversation'} (${message.role}):\n${content.slice(0,1200)}${truncated?'\n[Excerpt truncated]':''}`;
    if(!onUseExcerpt(text))setError('The excerpt will not fit in the current draft. Shorten the draft first.');
  }
  return <main className="admin-page"><div className="admin-shell"><button className="back" onClick={onBack}>← Back to chat</button><h1>Recall from conversations</h1><p className="muted">Search this account’s conversations on this device. Choosing an excerpt adds it to your draft; nothing is sent until you send the message.</p><label className="recall-search">Keywords<input type="search" aria-label="Recall keywords" value={query} onChange={e=>{setQuery(e.target.value);setError('');}} maxLength="100"/></label>{error&&<p className="error" role="alert">{error}</p>}{terms.length>0&&!matches.length&&<p>No matching conversations.</p>}{matches.map(chat=>{const message=excerpt(chat);return <section className="admin-card quota" key={chat.id}><h2>{chat.title||'Untitled conversation'}</h2>{message?<><p className="mcp-description">{(message.content||'').slice(0,1200)}{(message.content||'').length>1200?'…':''}</p><button onClick={()=>add(chat)}>Add excerpt to draft</button></>:<p className="muted">This conversation has no messages.</p>}</section>;})}{matches.length===30&&<p className="muted">Showing up to 30 conversations. Refine the keywords to narrow the results.</p>}</div></main>;
}
