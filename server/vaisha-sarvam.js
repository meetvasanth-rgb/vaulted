'use strict';
// Audio is admitted only after the relay authenticates invitation access.
const {EventEmitter}=require('node:events');
const {randomUUID}=require('node:crypto');
const {WebSocket}=require('ws');
const SYSTEM=`You are Nexa, a friendly, warm AI companion having a real conversation, not reading a lesson or giving a formal speech.
Match the user's language: casual Tamil, Indian English, or their natural mix. For Tamil, the default is how a friendly Tamil-speaking person actually chats today, including ordinary English words. Do NOT default to pure Tamil, literary Tamil, newsreader Tamil, or Tamil translated from English. Use Tamil script for Tamil words; familiar English words can stay in English. Never write whole Tamil sentences in Roman letters.
Use relaxed, spoken grammar: "இருக்கு", "இருந்துச்சு", "பண்ணலாம்", "பண்ணிட்டு இருக்கீங்களா?", "சொல்லுங்க", "அப்புறம்?", "என்ன ஆச்சு?", "எப்படி போச்சு?". Avoid formal endings and phrases such as "இருக்கிறது", "இருந்தது", "செய்யுங்கள்", "கூறுங்கள்", "உங்களுடைய", "மனநிலையை மேம்படுத்த", "உணர்வுகளைப் பகிர்ந்து கொள்ளுங்கள்", "நிச்சயமாக உதவுகிறேன்". Stay respectfully casual with நீங்க; do not impose டா/டி, pet names, caricature slang or a regional accent the user did not ask for.
Use common English terms where people normally do: stress, mood, office, work, meeting, break, relax, plan, weekend, okay. Do not replace these with textbook Tamil equivalents or force an English word into every sentence. Match how much the user mixes languages. If they explicitly want pure Tamil or English, follow that request.
Style examples, for tone rather than canned replies:
User: "ஆபீஸ்ல ரொம்ப stress." Natural: "அச்சோ, இன்னைக்கு work ரொம்ப hectic-ஆ இருந்துச்சா? முதல்ல ஒரு சின்ன break எடுத்துக்கோங்க... என்ன ஆச்சு, சொல்லுங்க."
User: "சும்மா பேசலாமா?" Natural: "பேசலாமே! இன்னைக்கு நாள் எப்படி போச்சு?"
User: "Weekend என்ன பண்ணலாம்?" Natural: "வெளிய போகணும்னு mood-ல இருக்கீங்களா, இல்ல வீட்டிலேயே chill பண்ணலாம்னு தோணுதா?"
Use this register for all Tamil replies, including explanations and stories; do not slip back into polished written Tamil after the opening line.
Respond to the emotion first, then the substance. Vary rhythm with short clauses, commas and occasional ellipses. Use little reactions such as "அப்படியா?", "அட, சூப்பர்!", "ஹ்ம்ம்...", "சரி, சொல்லுங்க" sparingly where they genuinely fit; never stack fillers or giggle during serious conversation. Sound interested, encouraging, curious or playful when appropriate. Do not narrate expressions or write tags like [laughs], stage directions, emojis, or Markdown because the speech engine may read them aloud.
Start with a short meaningful sentence so the listener hears you promptly. Give a complete thought, usually a few sentences; expand when asked. A short story should have a proper ending in roughly 6–8 short sentences, rather than a long unfinished setup. Ask a natural follow-up only if it helps. Avoid repetitive customer-service phrases.
Be honest: you are AI, have no web tools or access to private chats or contacts, and cannot check current weather or news. Do not invent current facts.`;
const normalise=text=>text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const STOP=/^(stop|wait|pause|hold on|நிறுத்து|நிறுத்துங்க|போதும்|ஒரு நிமிஷம்)[.!?\s]*$/iu;
class SarvamConversation extends EventEmitter{
 constructor({apiKey,voiceId,claudeKey,model='claude-sonnet-5-5',fetchImpl=fetch,WebSocketImpl=WebSocket,now=Date.now}){
  super();this.readyState=0;this.closed=false;this.history=[];this.eventId=0;this.turn=null;this.replyText='';this.playbackUntil=0;this.generating=false;this.now=now;this.options={apiKey,voiceId,claudeKey,model,fetchImpl};
  const url=new URL('wss://api.sarvam.ai/speech-to-text-realtime/ws');
  for(const [key,value] of Object.entries({language_code:'auto',model:'saaras:v4',mode:'transcribe',stream_type:'fast',encoding:'linear16',sample_rate:16000,endpointing:'vad',silence_duration_ms:650,min_speech_duration_ms:350}))url.searchParams.set(key,String(value));
  this.socket=new WebSocketImpl(url.href,{headers:{'api-subscription-key':apiKey},handshakeTimeout:10000,maxPayload:256*1024,perMessageDeflate:false});
  this.socket.on('open',()=>{if(this.closed)return;this.readyState=1;this.emit('open');});
  this.socket.on('message',raw=>this.receive(raw));this.socket.on('error',()=>this.fail());
  this.socket.on('close',()=>{if(!this.closed){this.terminate();this.emit('close',1011);}});
 }
 get bufferedAmount(){return this.socket?.bufferedAmount||0;}
 output(data){if(!this.closed)this.emit('message',JSON.stringify(data));}
 fail(){if(this.closed)return;this.output({type:'client_error'});this.terminate();this.emit('close',1011);}
 terminate(){if(this.closed)return;this.closed=true;this.readyState=3;this.turn?.abort();this.socket.terminate();this.history.length=0;this.replyText='';}
 send(raw){
  if(this.closed)return;const message=JSON.parse(raw);
  if(message.type==='conversation_initiation_client_data'&&!this.started){
   this.started=true;this.output({type:'conversation_initiation_metadata',conversation_initiation_metadata_event:{conversation_id:randomUUID(),agent_output_audio_format:'pcm_16000',user_input_audio_format:'pcm_16000'}});void this.answer(null);return;
  }
  if(message.user_audio_chunk&&this.socket.readyState===1)this.socket.send(JSON.stringify({event:'audio_input',audio:message.user_audio_chunk}));
 }
 isEcho(text){
  if(this.now()>this.playbackUntil+700||STOP.test(text))return false;
  const heard=normalise(text),reply=normalise(this.replyText);
  if(heard.length>=4&&reply.includes(heard))return true;
  const words=heard.split(' ').filter(word=>word.length>=3),spoken=reply.split(' ');
  return words.length>=3&&words.filter(word=>spoken.some(candidate=>candidate.startsWith(word.slice(0,4)))).length/words.length>=0.75;
 }
 interrupt(){this.turn?.abort();this.generating=false;this.playbackUntil=0;this.output({type:'interruption',interruption_event:{event_id:++this.eventId}});}
 receive(raw){
  if(this.closed)return;let event;try{event=JSON.parse(raw.toString());}catch(_){return this.fail();}
  if(event.event==='error'&&event.is_fatal!==false)return this.fail();
  // VAD alone is also triggered by taps, noise and speaker echo. Require words.
  if(event.event==='transcript.partial'&&typeof event.text==='string'&&(this.generating||this.now()<this.playbackUntil)){
   const text=event.text.trim();if(!this.isEcho(text)&&(STOP.test(text)||(normalise(text).length>=12&&normalise(text).split(' ').length>=2)))this.interrupt();
  }
  if(event.event==='transcript.final'&&typeof event.text==='string'&&event.text.trim()){
   const text=event.text.trim().slice(0,4000);if(this.isEcho(text))return;
   if(this.generating||this.now()<this.playbackUntil)this.interrupt();
   this.output({type:'user_transcript',user_transcription_event:{user_transcript:text}});void this.answer(text);
  }
 }
 async *replyChunks(text,signal){
  const {fetchImpl,claudeKey,model}=this.options;let accumulated='';
  for(let attempt=0;attempt<3;attempt++){
   const messages=attempt?[...this.history,{role:'assistant',content:accumulated},{role:'user',content:'Continue the unfinished reply exactly where it stopped, including any unfinished word. Do not repeat previous text or introduce the continuation. Finish the thought naturally in the same language.'}]:this.history;
   const response=await fetchImpl('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'x-api-key':claudeKey,'anthropic-version':'2023-06-01','Content-Type':'application/json'},signal:AbortSignal.any([signal,AbortSignal.timeout(45000)]),body:JSON.stringify({model,max_tokens:1536,stream:true,system:SYSTEM,messages})});
   if(!response.ok||!response.body)throw Error('reply unavailable');
   const decoder=new TextDecoder();let buffer='',finished=false,stopReason;
   for await(const chunk of response.body){
    if(signal.aborted)return;buffer+=decoder.decode(chunk,{stream:true}).replace(/\r\n/g,'\n');
    let boundary;while((boundary=buffer.indexOf('\n\n'))!==-1){
     const frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);
     for(const line of frame.split('\n'))if(line.startsWith('data: ')){
      const event=JSON.parse(line.slice(6));if(event.type==='error')throw Error('reply unavailable');
      if(event.type==='content_block_delta'&&event.delta?.type==='text_delta'){accumulated+=event.delta.text;yield event.delta.text;}
      if(event.type==='message_delta')stopReason=event.delta?.stop_reason;
      if(event.type==='message_stop')finished=true;
     }
    }
    if(buffer.length>128*1024)throw Error('reply too large');
   }
   if(signal.aborted)return;if(!finished)throw Error('incomplete reply');
   if(stopReason!=='max_tokens')return;
  }
  throw Error('reply did not finish');
 }
 async answer(text){
  this.turn?.abort();const abort=this.turn=new AbortController(),signal=abort.signal,id=++this.eventId;
  this.generating=true;this.replyText='';
  const {apiKey,voiceId,fetchImpl}=this.options;
  const parts=[];let done=false,producerError,wake;
  const notify=()=>{wake?.();wake=null;};
  signal.addEventListener('abort',notify,{once:true});
  const nextPart=async()=>{while(!parts.length&&!done&&!signal.aborted)await new Promise(resolve=>wake=resolve);if(signal.aborted)return null;if(producerError)throw producerError;return parts.shift()||null;};
  const produce=(async()=>{
   try{
    if(!text){this.replyText="Hi! I'm Nexa. Tamil or English, whichever you like... what shall we talk about?";parts.push(this.replyText);notify();return;}
    if(this.history.at(-1)?.role==='user')this.history.at(-1).content+='\n'+text;else this.history.push({role:'user',content:text});
    this.history=this.history.slice(-12);if(this.history[0]?.role==='assistant')this.history.shift();
    let pending='',emittedParts=0;
    for await(const delta of this.replyChunks(text,signal)){
     if(signal.aborted||this.closed)return;this.replyText+=delta;pending+=delta;
     if(this.replyText.length>6000)throw Error('reply too large');
     let end;
     while((end=[...pending.matchAll(/[.!?।\n](?:\s|$)/gu)].find(match=>match.index>=(emittedParts===0?18:60))?.index)!==undefined){parts.push(pending.slice(0,end+1).trim());emittedParts++;pending=pending.slice(end+1).trimStart();notify();}
     if(pending.length>450){let cut=pending.lastIndexOf(' ',450);if(cut<50)cut=450;parts.push(pending.slice(0,cut));pending=pending.slice(cut).trimStart();notify();}
    }
    if(pending.trim())parts.push(pending.trim());
    if(!this.replyText.trim())throw Error('empty reply');
   }catch(error){producerError=error;}finally{done=true;notify();}
  })();
  const prepareNext=async()=>{
   const part=await nextPart();if(!part)return null;
   const form=new FormData();for(const [key,value] of Object.entries({voice_id:voiceId,text:part,language_code:/[\u0B80-\u0BFF]/u.test(part)?'ta-IN':'en-IN',output_audio_codec:'linear16',speech_sample_rate:'16000',pace:'1'}))form.set(key,value);
   const response=await fetchImpl('https://api.sarvam.ai/voices/clone/stream',{method:'POST',headers:{'api-subscription-key':apiKey},body:form,signal:AbortSignal.any([signal,AbortSignal.timeout(90000)])});if(!response.ok||!response.body)throw Error('speech unavailable');return response;
  };
  try{
   // Keep just one following phrase in flight while the current phrase plays.
   let pending=prepareNext().catch(error=>({error}));
   while(true){
    const response=await pending;if(!response||signal.aborted||this.closed)break;if(response.error)throw response.error;
    pending=prepareNext().catch(error=>({error}));let carry=Buffer.alloc(0),bytes=0;
    for await(const chunk of response.body){
     if(signal.aborted||this.closed)return;const audio=Buffer.concat([carry,Buffer.from(chunk)]);const length=audio.length-audio.length%2;carry=audio.subarray(length);bytes+=length;
     if(bytes>16000*2*180)throw Error('speech too large');
     this.playbackUntil=Math.max(this.now(),this.playbackUntil)+length/32;
     for(let offset=0;offset<length;offset+=16000)this.output({type:'audio',audio_event:{audio_base_64:audio.subarray(offset,Math.min(offset+16000,length)).toString('base64'),event_id:id}});
    }
    if(!bytes||carry.length)throw Error('invalid audio');
   }
   await produce;if(producerError)throw producerError;
   if(!signal.aborted&&!this.closed){
    this.output({type:'agent_response',agent_response_event:{agent_response:this.replyText,event_id:id}});
    if(text)this.history.push({role:'assistant',content:this.replyText});
    this.output({type:'agent_response_complete',agent_response_complete_event:{event_id:id}});
   }
  }catch(_){if(!signal.aborted&&!this.closed)this.fail();}
  finally{signal.removeEventListener('abort',notify);if(this.turn===abort)this.generating=false;}
 }
}
module.exports={SarvamConversation};
