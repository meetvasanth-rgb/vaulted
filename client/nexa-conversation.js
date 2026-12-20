// Bounded conversation context and transcript pairing shared by all Nexa modes.
(function(root){
'use strict';
const clean=text=>typeof text==='string'?text.replace(/\[(?:laughs?|chuckles?|giggles?|sighs?|curious|excited|warmly|short pause|slow|whispers?|sad|happy)\]/gi,'').trim():'';
function createTranscriptRecorder({getTurns,name,mode,sessionId}){
 const seen=new Map();let pending=null,last=null;
 function record(message){
  const role=message?.role,text=clean(message?.message).slice(0,role==='user'?4000:16000);
  if(!['user','agent'].includes(role)||!text)return false;
  const turns=getTurns(),key=Number.isSafeInteger(message.event_id)?role+':'+message.event_id:null;
  const old=key?seen.get(key):null;
  if(old&&turns.includes(old)){old[role==='user'?'user':'assistant']=text;return true;}
  // Providers can echo a typed message after the UI has already recorded it.
  if(last?.role===role&&last.text===text&&turns.includes(last.turn)){if(key)seen.set(key,last.turn);return false;}
  let turn;
  if(role==='user'){
   if(pending?.state==='pending')pending.state='stopped';
   turn={user:text,assistant:'',citations:[],attachments:[],state:'pending',mode,companion:name,liveSession:sessionId};pending=turn;turns.push(turn);
  }else{
   turn=pending&&turns.includes(pending)&&!pending.assistant?pending:{user:'',assistant:'',citations:[],attachments:[],state:'complete',mode,companion:name,liveSession:sessionId};
   if(turn!==pending)turns.push(turn);turn.assistant=text;turn.state='complete';pending=null;
  }
  if(key)seen.set(key,turn);if(seen.size>120)seen.delete(seen.keys().next().value);
  last={role,text,turn};if(turns.length>30)turns.splice(0,turns.length-30);return true;
 }
 return {record,finish(){if(pending?.state==='pending')pending.state='stopped';pending=null;}};
}
function sharedVoiceContext(memory,turns){
 let value;try{value=JSON.parse(memory||'{"sessions":[]}');}catch{value={sessions:[]};}
 const sessions=Array.isArray(value.sessions)?value.sessions.slice(-7):[];
 // The current timeline is the freshest cross-mode context. Files never enter it.
 const entries=turns.filter(t=>t.state==='complete'&&t.user&&t.assistant).slice(-4).flatMap(t=>[{role:'user',text:t.user.slice(0,1000)},{role:'agent',text:t.assistant.slice(0,1000)}]);
 if(entries.length)sessions.push({summary:'Recent conversation in Nexa. Earlier files are not available; ask to reattach them.',turns:entries});
 const result={...(value.preferences?{preferences:value.preferences}:{}),...(value.remembered?{remembered:value.remembered}:{}),sessions};
 while(JSON.stringify(result).length>7000&&sessions.length){if(sessions.length>1)sessions.shift();else if(sessions[0].turns.length)sessions[0].turns.shift();else sessions.shift();}
 return JSON.stringify(result);
}
const api={createTranscriptRecorder,sharedVoiceContext};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.VaultlixNexaConversation=api;
})(typeof window!=='undefined'?window:globalThis);
