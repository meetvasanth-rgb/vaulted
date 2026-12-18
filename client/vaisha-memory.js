(function(root){
'use strict';
const clean=text=>typeof text==='string'?text.replace(/\[(?:laughs?|giggles?|sighs?|curious|excited|slow|whispers?|sad|happy)\]/gi,'').trim().slice(0,1600):'';
function normalise(value){return {sessions:(Array.isArray(value?.sessions)?value.sessions:[]).slice(-8).filter(s=>s&&typeof s.id==='string').map(s=>({id:s.id.slice(0,80),at:Number(s.at)||0,summary:clean(s.summary),entries:(Array.isArray(s.entries)?s.entries:[]).filter(e=>e&&['user','agent'].includes(e.role)&&clean(e.text)).slice(-24).map(e=>({role:e.role,text:clean(e.text),eventId:typeof e.eventId==='number'?e.eventId:null}))}))};}
function context(value){
 const sessions=normalise(value).sessions.map(s=>({summary:s.summary,turns:s.entries.slice(-8).map(e=>({role:e.role,text:e.text.slice(0,1000)}))}));
 while(sessions.length&&JSON.stringify({sessions}).length>7000){if(sessions.length>1)sessions.shift();else if(sessions[0].turns.length>1)sessions[0].turns.shift();else{sessions[0].summary=sessions[0].summary.slice(-800);sessions[0].turns=sessions[0].turns.map(e=>({...e,text:e.text.slice(-800)}));break;}}
 return JSON.stringify({sessions});
}
function create({load,save,clear,summarize,canSummarize=()=>true,onChange=()=>{},onError=()=>{},id=()=>crypto.randomUUID(),now=Date.now}){
 let value={sessions:[]},ready=false,current=null,epoch=0,task=null,abort=null,disposed=false,saveRevision=0;
 const snapshot=()=>JSON.parse(JSON.stringify(value));
 const persist=()=>{if(disposed)return;const revision=++saveRevision;onChange(snapshot());Promise.resolve(save(snapshot())).then(ok=>{if(ok===false&&!disposed&&revision===saveRevision)onError('Voice memory could not be saved on this device.');}).catch(()=>{if(!disposed&&revision===saveRevision)onError('Voice memory could not be saved on this device.');});};
 function cancel(){epoch++;saveRevision++;abort?.abort();abort=null;task=null;}
 async function ensure(){if(ready)return;const version=epoch;const loaded=await load();if(version!==epoch||disposed)return;value=normalise(loaded);ready=true;onChange(snapshot());}
 async function compress(sessionId){
  if(disposed||task||!canSummarize()||!summarize)return;
  const session=value.sessions.find(s=>s.id===sessionId);if(!session?.entries.length)return;
  const entries=JSON.parse(JSON.stringify(session.entries.slice(0,8))),previous=session.summary,version=epoch;const controller=abort=new AbortController();
  let compacted=false;const work=Promise.resolve().then(async()=>{try{
   const result=await summarize({summary:previous,entries:entries.map(e=>({role:e.role,text:e.text}))},controller.signal);
   if(disposed||version!==epoch||controller.signal.aborted||!clean(result))return;
   const latest=value.sessions.find(s=>s.id===sessionId);
   if(!latest||latest.summary!==previous||JSON.stringify(latest.entries.slice(0,entries.length))!==JSON.stringify(entries))return;
   latest.summary=clean(result);latest.entries=latest.entries.slice(entries.length);compacted=true;persist();
  }catch(_){}finally{if(task===work){task=null;abort=null;if(compacted&&!disposed&&!controller.signal.aborted&&canSummarize()&&value.sessions.find(s=>s.id===sessionId)?.entries.length>=8)queueMicrotask(()=>void compress(sessionId));}}});task=work;return work;
 }
 function start(){current=null;}
 function record(message){
  if(disposed||!ready)return;const role=message?.role==='user'?'user':message?.role==='agent'?'agent':null,text=clean(message?.message);if(!role||!text)return;
  let session=value.sessions.find(s=>s.id===current);
  if(!session){if(role!=='user')return;current=id();session={id:current,at:now(),summary:'',entries:[]};value.sessions.push(session);value.sessions=value.sessions.slice(-8);}
  const eventId=typeof message.event_id==='number'?message.event_id:null;
  const existing=eventId!==null?session.entries.find(e=>e.role===role&&e.eventId===eventId):null;
  if(existing)existing.text=text;else session.entries.push({role,text,eventId});
  session.entries=session.entries.slice(-24);persist();if(session.entries.length>=8)void compress(session.id);
 }
 function finish(){if(current)void compress(current);}
 function forgetLast(){cancel();current=null;value.sessions.pop();persist();}
 function clearAll(){cancel();current=null;value={sessions:[]};ready=true;clear();onChange(snapshot());}
 function dispose(){cancel();disposed=true;value={sessions:[]};current=null;}
 return {load:ensure,start,record,finish,forgetLast,clear:clearAll,dispose,snapshot,context:()=>context(value),compressLatest:()=>{const s=value.sessions.at(-1);return s?compress(s.id):Promise.resolve();}};
}
const api={create,normalise,context};if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.VaultlixNexaMemory=api;
})(typeof window!=='undefined'?window:globalThis);
