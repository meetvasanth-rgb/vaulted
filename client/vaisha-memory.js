(function(root){
'use strict';
const clean=text=>typeof text==='string'?text.replace(/\[(?:laughs?|giggles?|sighs?|curious|excited|slow|whispers?|sad|happy)\]/gi,'').trim().slice(0,1600):'';
const nameText=text=>clean(text).replace(/[<>\r\n]/g,'').trim().slice(0,60);
function addressDirective(text){
 let result=/\b(?:don't|do not|stop|never)\s+(?:call|calling|address|addressing)\s+me\b/i.test(text)||/என்னை.{0,60}(?:கூப்பிடாத|அழைக்காத)/u.test(text)?'':null;
 for(const match of text.matchAll(/\b(?:call|address|refer to)\s+me\s+(?:as\s+)?["“']?([^,.!?;\n"”]{1,90})/gi)){
  if(/(?:don't|do not|stop|never)\s*$/i.test(text.slice(Math.max(0,match.index-20),match.index)))continue;
  const name=nameText(match[1].split(/\s+(?:from now|please|instead|every|always|only|but|and|for now|in future)\b/i)[0]);
  if(name&&!/^(?:that|what|when|back|later|tomorrow|next week)$/i.test(name))result=name;
 }
 const tamil=text.match(/என்னை\s*["“']?(.{1,60}?)["”']?\s*(?:என்று|ன்னு|னு|ஆக)\s*(?:கூப்பிடு|அழை)/u);
 if(tamil&&!/என்னை.{0,60}(?:கூப்பிடாத|அழைக்காத)/u.test(text))result=nameText(tamil[1]);
 const tanglish=text.match(/\b(?:enna|ennai)\s+(.{1,60}?)\s+(?:nu|nnu|endru)\s+(?:koopidu|koppidu|azha)/i);
 if(tanglish)result=nameText(tanglish[1]);
 return result;
}
function rememberDirective(text){
 return /\bremember\s+(?:that|this|my|i\b)|\b(?:don't|do not|never)\s+forget\s+(?:that|my)\b/i.test(text)||/(?:ஞாபக|நினைவில்).{0,24}(?:வை|வச்|வெச்)|மறக்காத|மறந்துடாத/u.test(text);
}
function normalise(value){
 const sessions=(Array.isArray(value?.sessions)?value.sessions:[]).slice(-8).filter(s=>s&&typeof s.id==='string').map(s=>({id:s.id.slice(0,80),at:Number(s.at)||0,summary:clean(s.summary),entries:(Array.isArray(s.entries)?s.entries:[]).filter(e=>e&&['user','agent'].includes(e.role)&&clean(e.text)).slice(-24).map(e=>({role:e.role,text:clean(e.text),eventId:typeof e.eventId==='number'?e.eventId:null}))}));
 let address=null;
 if(value?.preferences&&typeof value.preferences.addressAs==='string')address=nameText(value.preferences.addressAs);
 else for(const s of sessions)for(const e of s.entries)if(e.role==='user'){const found=addressDirective(e.text);if(found!==null)address=found;}
 const remembered=(Array.isArray(value?.remembered)?value.remembered:[]).map(t=>clean(t).slice(0,300)).filter(Boolean).slice(-12);
 return {...(address!==null?{preferences:{addressAs:address}}:{}),...(remembered.length?{remembered}:{}),sessions};
}
function context(value){
 const data=normalise(value),sessions=data.sessions.map(s=>({summary:s.summary,turns:s.entries.slice(-8).map(e=>({role:e.role,text:e.text.slice(0,1000)}))}));
 const result={...(data.preferences?.addressAs?{preferences:data.preferences}:{}),...(data.remembered?.length?{remembered:data.remembered}:{}),sessions};
 while(sessions.length&&JSON.stringify(result).length>7000){if(sessions.length>1)sessions.shift();else if(sessions[0].turns.length>1)sessions[0].turns.shift();else{sessions[0].summary=sessions[0].summary.slice(-800);sessions[0].turns=sessions[0].turns.map(e=>({...e,text:e.text.slice(-800)}));if(JSON.stringify(result).length>7000)sessions.shift();break;}}
 return JSON.stringify(result);
}
function create({load,save,clear,summarize,canSummarize=()=>true,onChange=()=>{},onError=()=>{},id=()=>crypto.randomUUID(),now=Date.now}){
 let value={sessions:[]},ready=false,current=null,epoch=0,task=null,abort=null,disposed=false,saveRevision=0;
 const snapshot=()=>JSON.parse(JSON.stringify(value));
 const persist=()=>{if(disposed)return;const revision=++saveRevision;onChange(snapshot());Promise.resolve(save(snapshot())).then(ok=>{if(ok===false&&!disposed&&revision===saveRevision)onError('Voice memory could not be saved on this device.');}).catch(()=>{if(!disposed&&revision===saveRevision)onError('Voice memory could not be saved on this device.');});};
 function cancel(){epoch++;saveRevision++;abort?.abort();abort=null;task=null;}
 async function ensure(){if(ready)return;const version=epoch;const loaded=await load();if(version!==epoch||disposed)return;value=normalise(loaded);ready=true;onChange(snapshot());if(value.preferences&&!loaded?.preferences)persist();}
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
  if(role==='user'){
   const address=addressDirective(text);
   if(address!==null)value.preferences={addressAs:address};
   else if(rememberDirective(text)){
    const note=text.slice(0,300);value.remembered=(value.remembered||[]).filter(t=>t.toLocaleLowerCase()!==note.toLocaleLowerCase());value.remembered.push(note);value.remembered=value.remembered.slice(-12);
   }
  }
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
 function setAddressAs(name){if(disposed||!ready||typeof name!=='string'||name.length>60)return false;value.preferences={addressAs:nameText(name)};persist();return true;}
 return {load:ensure,start,record,finish,forgetLast,clear:clearAll,dispose,snapshot,setAddressAs,context:()=>context(value),compressLatest:()=>{const s=value.sessions.at(-1);return s?compress(s.id):Promise.resolve();}};
}
const api={create,normalise,context,addressDirective};if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.VaultlixNexaMemory=api;
})(typeof window!=='undefined'?window:globalThis);
