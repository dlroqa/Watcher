import React,{useEffect,useState} from 'react';
export default function Usage({revision}){
  const [usage,setUsage]=useState(null),[failed,setFailed]=useState(false);
  useEffect(()=>{
    let active=true,timer;
    async function refresh(){try{const response=await fetch('/api/usage');if(!response.ok)throw new Error('unavailable');const value=await response.json();if(!active)return;setUsage(value);setFailed(false);clearTimeout(timer);timer=setTimeout(refresh,Math.max(1000,Date.parse(value.resetsAt)-Date.now()+1000));}catch{if(active){setUsage(null);setFailed(true);}}}
    refresh();window.addEventListener('focus',refresh);
    return ()=>{active=false;clearTimeout(timer);window.removeEventListener('focus',refresh);};
  },[revision]);
  if(failed)return <span className="usage" aria-label="Daily usage">Usage unavailable</span>;
  if(!usage)return null;
  return <span className="usage" aria-label="Daily usage">{usage.used} / {usage.limit} requests today · resets 00:00 UTC</span>;
}
