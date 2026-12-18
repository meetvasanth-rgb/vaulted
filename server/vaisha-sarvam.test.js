'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter,once}=require('node:events');
const {SarvamConversation}=require('./vaisha-sarvam');
const tick=()=>new Promise(r=>setTimeout(r,5));
function fixture(options={}){
 const calls=[],events=[];let socket;
 class Socket extends EventEmitter{constructor(url,config){super();this.readyState=1;this.bufferedAmount=0;this.sent=[];socket=this;calls.push({url,config});setImmediate(()=>this.emit('open'));}send(raw){this.sent.push(JSON.parse(raw));}terminate(){this.ended=true;this.readyState=3;}}
 const fetchImpl=async(url,config)=>{calls.push({url,config});if(url.includes('anthropic'))return {ok:true,body:(async function*(){yield Buffer.from('data: '+JSON.stringify({type:'content_block_delta',delta:{type:'text_delta',text:'வணக்கம்! நிச்சயமாக, தமிழில் பேசலாம்.'}})+'\n\ndata: '+JSON.stringify({type:'message_stop'})+'\n\n');})()};return {ok:true,body:(async function*(){yield Buffer.from([1,2,3]);yield Buffer.from([4,5,6]);})()};};
 const voice=new SarvamConversation({apiKey:'sarvam-private',voiceId:'saved-mira',claudeKey:'claude-private',fetchImpl,WebSocketImpl:Socket,...options});voice.on('message',raw=>events.push(JSON.parse(raw)));
 return {voice,calls,events,get socket(){return socket;}};
}
test('Sarvam receives only PCM, auto-detects language, and streams aligned Tamil audio in the saved voice',async t=>{
 const h=fixture();t.after(()=>h.voice.terminate());await once(h.voice,'open');h.voice.send(JSON.stringify({type:'conversation_initiation_client_data',dynamic_variables:{vaultlix_session:'never-to-provider'}}));await tick();
 assert.equal(new URL(h.calls[0].url).searchParams.get('language_code'),'auto');assert.equal(h.calls[0].config.headers['api-subscription-key'],'sarvam-private');
 h.voice.send(JSON.stringify({user_audio_chunk:'AAAA'}));assert.deepEqual(h.socket.sent.at(-1),{event:'audio_input',audio:'AAAA'});
 h.socket.emit('message',JSON.stringify({event:'transcript.final',text:'தமிழில் பேசலாமா?'}));await tick();
 const claude=h.calls.find(c=>c.url.includes('anthropic'));assert.equal(JSON.parse(claude.config.body).messages[0].content,'தமிழில் பேசலாமா?');
 const tts=h.calls.filter(c=>c.url.includes('clone/stream')).at(-1);assert.equal(tts.config.body.get('voice_id'),'saved-mira');assert.equal(tts.config.body.get('language_code'),'ta-IN');assert.equal(tts.config.body.get('speech_sample_rate'),'16000');
 const audio=h.events.filter(e=>e.type==='audio');assert.ok(audio.length);assert.ok(audio.every(e=>Buffer.from(e.audio_event.audio_base_64,'base64').length%2===0));
 assert.ok(!JSON.stringify(h.calls).includes('never-to-provider'));assert.ok(!JSON.stringify(h.events).includes('private'));
});
test('interruption aborts in-flight speech and closing clears history and pending work',async()=>{
 let pending;const h=fixture({fetchImpl:async(_url,config)=>{pending=config.signal;await new Promise((_r,reject)=>config.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));}});
 await once(h.voice,'open');h.voice.send(JSON.stringify({type:'conversation_initiation_client_data'}));await tick();h.socket.emit('message',JSON.stringify({event:'vad.speech_start'}));assert.equal(pending.aborted,false);h.socket.emit('message',JSON.stringify({event:'transcript.partial',text:'Wait, I have another question'}));assert.equal(pending.aborted,true);assert.equal(h.events.at(-1).type,'interruption');
 h.voice.history.push({role:'user',content:'temporary'});h.voice.terminate();assert.equal(h.voice.history.length,0);assert.equal(h.socket.ended,true);await tick();assert.ok(!h.events.some(e=>e.type==='client_error'));
});
test('provider failures close audio without leaking provider responses or keys',async()=>{
 const h=fixture({fetchImpl:async()=>({ok:false,status:401})});await once(h.voice,'open');h.voice.send(JSON.stringify({type:'conversation_initiation_client_data'}));await tick();assert.equal(h.voice.closed,true);assert.ok(h.events.some(e=>e.type==='client_error'));assert.ok(!JSON.stringify(h.events).includes('private'));
});

test('noise-only VAD and playback echo do not cut off the reply; real words still interrupt',async()=>{
 let signal;const h=fixture({now:()=>1000,fetchImpl:async(_url,config)=>{signal=config.signal;await new Promise((_r,reject)=>config.signal.addEventListener('abort',()=>reject(Error('cancel')),{once:true}));}});
 await once(h.voice,'open');h.voice.send(JSON.stringify({type:'conversation_initiation_client_data'}));await tick();h.voice.replyText='சரி, நீங்க சொல்றதைக் கேட்டுக்கிட்டு இருக்கேன்.';h.voice.playbackUntil=3000;
 h.socket.emit('message',JSON.stringify({event:'vad.speech_start'}));h.socket.emit('message',JSON.stringify({event:'transcript.partial',text:'நீங்க சொல்றதைக் கேட்டுக்கிட்டு இருக்கேன்'}));
 assert.equal(signal.aborted,false);assert.ok(!h.events.some(e=>e.type==='interruption'));
 h.socket.emit('message',JSON.stringify({event:'transcript.partial',text:'நிறுத்துங்க'}));assert.equal(signal.aborted,true);assert.equal(h.events.at(-1).type,'interruption');h.voice.terminate();
});
test('first sentence is spoken before Claude finishes the reply, and every audio chunk completes',async t=>{
 let release,modelFinished=false,speechBeforeFinish=false;const first='அப்படியா? சரி, என்ன நடந்துச்சுன்னு நிதானமா சொல்லுங்க, நான் கேட்டுக்கிட்டு இருக்கேன். ';
 const h=fixture({fetchImpl:async(url)=>url.includes('anthropic')?{ok:true,body:(async function*(){yield Buffer.from('data: '+JSON.stringify({type:'content_block_delta',delta:{type:'text_delta',text:first}})+'\n\n');await new Promise(r=>release=r);modelFinished=true;yield Buffer.from('data: '+JSON.stringify({type:'content_block_delta',delta:{type:'text_delta',text:'ஒண்ணும் அவசரம் இல்ல, மெதுவா பேசலாம்.'}})+'\n\ndata: '+JSON.stringify({type:'message_stop'})+'\n\n');})()}:{ok:true,body:(async function*(){speechBeforeFinish ||= !modelFinished;yield Buffer.from([1,2,3,4]);})()}});t.after(()=>h.voice.terminate());
 await once(h.voice,'open');h.socket.emit('message',JSON.stringify({event:'transcript.final',text:'இன்று கொஞ்சம் கவலையா இருக்கு'}));await tick();assert.equal(speechBeforeFinish,true);assert.ok(h.events.some(e=>e.type==='audio'));assert.equal(modelFinished,false);
 release();await tick();assert.ok(h.events.some(e=>e.type==='agent_response_complete'));assert.equal(h.events.filter(e=>e.type==='audio').length,2);
});

test('a model token limit continues the unfinished reply instead of reporting a cut-off answer as complete',async t=>{
 let requests=0;const h=fixture({fetchImpl:async(url,config)=>{
 if(!url.includes('anthropic'))return {ok:true,body:(async function*(){yield Buffer.from([1,2]);})()};
 requests++;const body=JSON.parse(config.body);if(requests===2){assert.equal(body.messages.at(-2).content,'அந்தப் பறவை ஒரு கூடு கட்டி');assert.match(body.messages.at(-1).content,/Continue the unfinished reply/);}
 const text=requests===1?'அந்தப் பறவை ஒரு கூடு கட்டி':'ச்சு. அப்புறம் சந்தோஷமா வாழ்ந்துச்சு.';
 return {ok:true,body:(async function*(){yield Buffer.from('data: '+JSON.stringify({type:'content_block_delta',delta:{type:'text_delta',text}})+'\n\ndata: '+JSON.stringify({type:'message_delta',delta:{stop_reason:requests===1?'max_tokens':'end_turn'}})+'\n\ndata: '+JSON.stringify({type:'message_stop'})+'\n\n');})()};
 }});t.after(()=>h.voice.terminate());await once(h.voice,'open');h.socket.emit('message',JSON.stringify({event:'transcript.final',text:'ஒரு கதை சொல்லுங்க'}));await tick();
 assert.equal(requests,2);assert.equal(h.events.find(e=>e.type==='agent_response').agent_response_event.agent_response,'அந்தப் பறவை ஒரு கூடு கட்டிச்சு. அப்புறம் சந்தோஷமா வாழ்ந்துச்சு.');assert.ok(h.events.some(e=>e.type==='agent_response_complete'));
});
