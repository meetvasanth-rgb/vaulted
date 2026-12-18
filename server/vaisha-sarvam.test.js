'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter,once}=require('node:events');
const {SarvamConversation}=require('./vaisha-sarvam');
const tick=()=>new Promise(r=>setTimeout(r,5));
function fixture(options={}){
 const calls=[],events=[];let socket;
 class Socket extends EventEmitter{constructor(url,config){super();this.readyState=1;this.bufferedAmount=0;this.sent=[];socket=this;calls.push({url,config});setImmediate(()=>this.emit('open'));}send(raw){this.sent.push(JSON.parse(raw));}terminate(){this.ended=true;this.readyState=3;}}
 const fetchImpl=async(url,config)=>{calls.push({url,config});if(url.includes('anthropic'))return {ok:true,json:async()=>({content:[{type:'text',text:'வணக்கம்! நிச்சயமாக, தமிழில் பேசலாம்.'}]})};return {ok:true,body:(async function*(){yield Buffer.from([1,2,3]);yield Buffer.from([4,5,6]);})()};};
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
 await once(h.voice,'open');h.voice.send(JSON.stringify({type:'conversation_initiation_client_data'}));await tick();h.socket.emit('message',JSON.stringify({event:'vad.speech_start'}));assert.equal(pending.aborted,true);assert.equal(h.events.at(-1).type,'interruption');
 h.voice.history.push({role:'user',content:'temporary'});h.voice.terminate();assert.equal(h.voice.history.length,0);assert.equal(h.socket.ended,true);await tick();assert.ok(!h.events.some(e=>e.type==='client_error'));
});
test('provider failures close audio without leaking provider responses or keys',async()=>{
 const h=fixture({fetchImpl:async()=>({ok:false,status:401})});await once(h.voice,'open');h.voice.send(JSON.stringify({type:'conversation_initiation_client_data'}));await tick();assert.equal(h.voice.closed,true);assert.ok(h.events.some(e=>e.type==='client_error'));assert.ok(!JSON.stringify(h.events).includes('private'));
});
