'use strict';
// Adapts Sarvam + Claude to the app's existing live-audio event protocol.
// This object receives audio only after the relay authenticates invitation access.
const {EventEmitter}=require('node:events');
const {randomUUID}=require('node:crypto');
const {WebSocket}=require('ws');
const SYSTEM="You are Nexa, a warm, expressive conversational assistant. Reply in the user's language: natural spoken Tamil, Indian English, or a natural mixture. Write Tamil words in Tamil script, never Romanised Tamil, so speech is pronounced correctly. Use everyday Indian phrasing without forced slang. Keep spoken answers concise, usually 2–4 sentences, with no Markdown, stage directions or audio tags. Be honest about uncertainty. You have no web access or private chat/contact access. Do not pretend to know current weather or news. Never claim to be human.";
class SarvamConversation extends EventEmitter{
 constructor({apiKey,voiceId,claudeKey,model='claude-sonnet-5-5',fetchImpl=fetch,WebSocketImpl=WebSocket}){
  super();this.readyState=0;this.closed=false;this.history=[];this.eventId=0;this.turn=null;this.options={apiKey,voiceId,claudeKey,model,fetchImpl};
  const url=new URL('wss://api.sarvam.ai/speech-to-text-realtime/ws');
  for(const [key,value] of Object.entries({language_code:'auto',model:'saaras:v4',mode:'transcribe',stream_type:'fast',encoding:'linear16',sample_rate:16000,endpointing:'vad',silence_duration_ms:700,min_speech_duration_ms:300}))url.searchParams.set(key,String(value));
  this.socket=new WebSocketImpl(url.href,{headers:{'api-subscription-key':apiKey},handshakeTimeout:10000,maxPayload:256*1024,perMessageDeflate:false});
  this.socket.on('open',()=>{if(this.closed)return;this.readyState=1;this.emit('open');});
  this.socket.on('message',raw=>this.receive(raw));
  this.socket.on('error',()=>this.fail());
  this.socket.on('close',()=>{if(!this.closed){this.terminate();this.emit('close',1011);}});
 }
 get bufferedAmount(){return this.socket?.bufferedAmount||0;}
 output(data){if(!this.closed)this.emit('message',JSON.stringify(data));}
 fail(){if(this.closed)return;this.output({type:'client_error'});this.terminate();this.emit('close',1011);}
 terminate(){if(this.closed)return;this.closed=true;this.readyState=3;this.turn?.abort();this.socket.terminate();this.history.length=0;}
 send(raw){
  if(this.closed)return;const message=JSON.parse(raw);
  if(message.type==='conversation_initiation_client_data'&&!this.started){
   this.started=true;
   this.output({type:'conversation_initiation_metadata',conversation_initiation_metadata_event:{conversation_id:randomUUID(),agent_output_audio_format:'pcm_16000',user_input_audio_format:'pcm_16000'}});
   void this.answer(null);return;
  }
  if(message.user_audio_chunk&&this.socket.readyState===1)this.socket.send(JSON.stringify({event:'audio_input',audio:message.user_audio_chunk}));
 }
 receive(raw){
  if(this.closed)return;let event;try{event=JSON.parse(raw.toString());}catch(_){return this.fail();}
  if(event.event==='error'&&event.is_fatal!==false)return this.fail();
  if(event.event==='vad.speech_start'){
   this.turn?.abort();this.output({type:'interruption',interruption_event:{event_id:++this.eventId}});
  }
  if(event.event==='transcript.final'&&typeof event.text==='string'&&event.text.trim()){
   const text=event.text.trim().slice(0,4000);this.output({type:'user_transcript',user_transcription_event:{user_transcript:text}});void this.answer(text);
  }
 }
 async answer(text){
  this.turn?.abort();const abort=this.turn=new AbortController(),signal=AbortSignal.any([abort.signal,AbortSignal.timeout(45000)]),id=++this.eventId;
  const {apiKey,voiceId,claudeKey,model,fetchImpl}=this.options;
  try{
   let reply="Hi, I'm Nexa. You can speak to me in Tamil or English. What would you like to talk about?";
   if(text){
    if(this.history.at(-1)?.role==='user')this.history.at(-1).content+='\n'+text;else this.history.push({role:'user',content:text});
    this.history=this.history.slice(-12);if(this.history[0]?.role==='assistant')this.history.shift();
    const response=await fetchImpl('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'x-api-key':claudeKey,'anthropic-version':'2023-06-01','Content-Type':'application/json'},signal,body:JSON.stringify({model,max_tokens:320,system:SYSTEM,messages:this.history})});
    if(!response.ok)throw Error('reply unavailable');
    const data=await response.json();reply=(data.content||[]).filter(x=>x.type==='text').map(x=>x.text).join(' ').trim().slice(0,3000);if(!reply)throw Error('empty reply');
   }
   if(signal.aborted||this.closed)return;
   this.output({type:'agent_response',agent_response_event:{agent_response:reply,event_id:id}});
   // Split at sentence boundaries to stay below Sarvam's 1000-character limit.
   const sentences=reply.match(/[^.!?।\n]+[.!?।\n]*/gu)||[reply];const parts=[];
   for(const sentence of sentences){for(let offset=0;offset<sentence.length;offset+=900){const piece=sentence.slice(offset,offset+900);if(parts.length&&parts.at(-1).length+piece.length<=900)parts[parts.length-1]+=piece;else parts.push(piece);}}
   for(const part of parts){
    const form=new FormData();for(const [key,value] of Object.entries({voice_id:voiceId,text:part,language_code:/[\u0B80-\u0BFF]/u.test(part)?'ta-IN':'en-IN',output_audio_codec:'linear16',speech_sample_rate:'16000',pace:'1'}))form.set(key,value);
    const response=await fetchImpl('https://api.sarvam.ai/voices/clone/stream',{method:'POST',headers:{'api-subscription-key':apiKey},body:form,signal});if(!response.ok||!response.body)throw Error('speech unavailable');
    let carry=Buffer.alloc(0),bytes=0;
    for await(const chunk of response.body){
     if(signal.aborted||this.closed)return;
     const audio=Buffer.concat([carry,Buffer.from(chunk)]);const length=audio.length-audio.length%2;carry=audio.subarray(length);bytes+=length;
     if(bytes>16000*2*180)throw Error('speech too large');
     for(let offset=0;offset<length;offset+=16000)this.output({type:'audio',audio_event:{audio_base_64:audio.subarray(offset,Math.min(offset+16000,length)).toString('base64'),event_id:id}});
    }
    if(!bytes||carry.length)throw Error('invalid audio');
   }
   if(text&&!signal.aborted&&!this.closed)this.history.push({role:'assistant',content:reply});
  }catch(_){if(!abort.signal.aborted&&!this.closed)this.fail();}
 }
}
module.exports={SarvamConversation};
