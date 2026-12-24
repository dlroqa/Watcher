import React,{useState} from 'react';
import {searchChats} from './search.js';
import {recallMessages} from './recall-search.js';
import {showDirectionalControls,containsDirectionalControls} from './directional-display.js';

export default function Recall({chats,onBack,onUseExcerpt}){
  const [query,setQuery]=useState(''),[error,setError]=useState('');
  const terms=query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const matches=terms.length?searchChats(chats,query).slice(0,30):[];
  function add(chat,item){
    const {message,excerpt}=item;
    const text=`Conversation excerpt from ${chat.title||'Untitled conversation'} (${message.role}${message.role==='assistant'&&message.status==='incomplete'?', response incomplete':''}):\n${excerpt.before?'[Earlier text omitted]\n':''}${excerpt.text}${excerpt.after?'\n[Later text omitted]':''}`;
    if(containsDirectionalControls(text)&&!window.confirm('This excerpt or its conversation title contains directional formatting controls. The chat draft will retain the original characters, which can alter how text is displayed. Add it unchanged?'))return;
    if(!onUseExcerpt(text))setError('The excerpt will not fit in the current draft. Shorten the draft first.');
  }
  return <main className="admin-page"><div className="admin-shell"><button className="back" onClick={onBack}>← Back to chat</button><h1>Recall from conversations</h1><p className="muted">Search this account’s conversations on this device. Choosing an excerpt adds it to your draft; nothing is sent until you send the message. Directional formatting controls appear as ⟦U+…⟧ during review.</p><label className="recall-search">Keywords<input type="search" aria-label="Recall keywords" value={query} onChange={e=>{setQuery(e.target.value);setError('');}} maxLength="100"/></label>{error&&<p className="error" role="alert">{error}</p>}{terms.length>0&&!matches.length&&<p>No matching conversations.</p>}{matches.map(chat=>{const items=recallMessages(chat,terms);return <section className="admin-card quota" key={chat.id}><h2 dir="auto">{showDirectionalControls(chat.title||'Untitled conversation')}</h2>{items.length?items.map((item,index)=><div className="recall-item" key={index}><small>{item.message.role}{item.message.role==='assistant'&&item.message.status==='incomplete'&&' · response incomplete'}</small><p className="mcp-description" dir="auto">{item.excerpt.before?'…':''}{showDirectionalControls(item.excerpt.text)}{item.excerpt.after?'…':''}</p><button onClick={()=>add(chat,item)}>Add excerpt to draft</button></div>):<p className="muted">This conversation has no messages.</p>}{items.length===5&&<p className="muted">Showing up to five messages in this conversation.</p>}</section>;})}{matches.length===30&&<p className="muted">Showing up to 30 conversations. Refine the keywords to narrow the results.</p>}</div></main>;
}
