import React,{useEffect,useState} from 'react';
export default function Usage({revision}){
  const [usage,setUsage]=useState(null),[failed,setFailed]=useState(false);
  useEffect(()=>{
    let active=true,timer,generation=0;
    async function refresh(){
      const request=++generation;clearTimeout(timer);
      try{const response=await fetch('/api/usage');if(!response.ok)throw new Error('unavailable');const value=await response.json();if(!active||request!==generation)return;setUsage(value);setFailed(false);const remaining=Date.parse(value.resetsAt)-Date.now();if(Number.isFinite(remaining))timer=setTimeout(refresh,remaining>0?Math.min(remaining+1000,2147483647):60000);}
      catch{if(active&&request===generation){setUsage(null);setFailed(true);}}
    }
    refresh();window.addEventListener('focus',refresh);
    return ()=>{active=false;generation++;clearTimeout(timer);window.removeEventListener('focus',refresh);};
  },[revision]);
  if(failed)return <span className="usage" aria-label="Daily usage">Usage unavailable</span>;
  if(!usage)return null;
  return <span className="usage" aria-label="Daily usage">{usage.used} / {usage.limit} requests today · resets 00:00 UTC</span>;
}
