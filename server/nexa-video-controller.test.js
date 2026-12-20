const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
function harness({delayed=false,delayedEnd=false}={}){
 let finish,finishEnd;const states=[],requests=[],native=[],events={},intervals=new Map();let live,ended=0,tracksStopped=0;const mediaEvents={};const target={srcObject:null,play:async()=>{},pause(){},closest:()=>({}),addEventListener:(e,fn)=>mediaEvents[e]=fn,removeEventListener:e=>delete mediaEvents[e]};
 class MediaStream{constructor(){this.tracks=[];}getTracks(){return this.tracks;}addTrack(t){this.tracks.push(t);}removeTrack(t){this.tracks=this.tracks.filter(x=>x!==t);}}
 class AvatarSession{
  constructor(){live=this;this.handlers={};this.mic={isEnabled:true,toggle:async()=>{this.mic.isEnabled=!this.mic.isEnabled;}};}
  streamTo(){throw Error('Separate video playback is disabled');} attachAudio(element){assert.equal(element.muted,true);this.audioAttached=true;} on(event,fn){this.handlers[event]=fn;}
  async _connect(url,token,options){assert.equal(this.audioAttached,true);assert.equal(options.video,false);if(delayed)await new Promise(r=>finish=r);}
  async end(){ended++;}
 }
 const document={hidden:false,body:{appendChild(){}},createElement:()=>({play:async()=>{},pause(){},remove(){}}),addEventListener:(e,fn)=>events[e]=fn};
 const context={MediaStream,createVideoCallControls:()=>({show(){},destroy(){}}),AvatarSession,consumeSession:async()=>({url:'wss://runway',token:'ephemeral'}),AvatarEvent:{AvatarVideoReady:'video',AvatarAudioReady:'audio',AvatarSpeechStarted:'speak',AvatarSpeechEnded:'listen',Error:'error',StateChanged:'state',ConnectionQualityChanged:'quality'},window:{VaultlixAndroid:{setNexaScreenAwake:v=>native.push(v)},addEventListener:(e,fn)=>events[e]=fn},document,navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){tracksStopped++;}}]})}},crypto:require('node:crypto').webcrypto,AbortSignal,setInterval:fn=>{const id=intervals.size+1;intervals.set(id,fn);return id;},clearInterval:id=>intervals.delete(id),fetch:async(url,opts)=>{requests.push({url,opts});if(delayedEnd&&url.endsWith('/end'))await new Promise(r=>finishEnd=r);return {ok:true,json:async()=>({sessionId:'id',sessionKey:'key'})};}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../client/nexa-video-entry.js'),'utf8').replace(/^import .*?;\n/gm,''),context);
 const api=context.window.VaultlixNexaVideo;
 return {api,target,context,states,requests,native,events,document,intervals,mediaEvents,get live(){return live;},get ended(){return ended;},get tracksStopped(){return tracksStopped;},finish:()=>finish(),finishEnd:()=>finishEnd(),start:(voice='meera',extra={})=>api.start({...extra,voice,credentials:{accountId:'account',sessionToken:'token'},target,canContinue:()=>!document.hidden,onState:s=>states.push(s)})};
}
test('video has one audible player, disables the camera, and closes mic and session on End',async()=>{
 const h=harness();await h.start();assert.equal(h.tracksStopped,1);assert.equal(h.states.at(-1).active,true);await h.api.mute();assert.equal(h.states.at(-1).muted,true);h.api.resume();h.api.end();assert.equal(h.native.at(-1),false);assert.equal(h.intervals.size,0);assert.equal(h.ended,1);assert.ok(h.requests.at(-1).url.endsWith('/end'));assert.equal(h.requests.at(-1).opts.keepalive,true);
});
test('backgrounding ends video and restores automatic display locking',async()=>{
 const h=harness();await h.start();h.document.hidden=true;h.events.visibilitychange();assert.equal(h.states.at(-1).active,false);assert.equal(h.native.at(-1),false);
});
test('late SDK connection cannot resurrect a closed video preview',async()=>{
 const h=harness({delayed:true});const p=h.start();while(!h.live)await new Promise(r=>setImmediate(r));h.api.end();h.finish();await p;assert.equal(h.states.at(-1).active,false);assert.equal(h.ended,2);assert.equal(h.intervals.size,0);
});

test('audio and video use the same playback stream; replacement tracks do not accumulate',async()=>{
 const h=harness();await h.start();const video={kind:'video',id:1},audio={kind:'audio',id:2},newAudio={kind:'audio',id:3};
 h.live.handlers.video(video);h.live.handlers.audio(audio);assert.deepEqual(h.target.srcObject.getTracks(),[video,audio]);
 h.live.handlers.audio(newAudio);assert.deepEqual(h.target.srcObject.getTracks(),[video,newAudio]);h.api.end();assert.equal(h.target.srcObject,null);
});

test('Nilan selection is sent to the authenticated video route and shown in call status',async()=>{const h=harness();await h.start('nilan');assert.equal(JSON.parse(h.requests[0].opts.body).voice,'nilan');assert.equal(h.states.at(-1).status,'Connected · Speak to Nilan');h.live.handlers.speak();assert.equal(h.states.at(-1).status,'Nilan is speaking…');h.api.end();});

test('reopening waits for the previous server session to finish closing',async()=>{const h=harness({delayedEnd:true});await h.start('nilan');h.api.end();const again=h.start('nilan');await new Promise(r=>setImmediate(r));assert.equal(h.requests.filter(r=>r.url.endsWith('/start')).length,1);assert.equal(h.states.at(-1).status,'Closing the previous video…');h.finishEnd();await again;assert.equal(h.requests.filter(r=>r.url.endsWith('/start')).length,2);assert.equal(h.states.at(-1).status,'Connected · Speak to Nilan');h.api.end();h.finishEnd();});

test('saved context is sent only on Start, and final video text is saved before reconnecting',async()=>{
 const h=harness(),recorded=[];let finished=false;
 h.context.fetch=async(url,opts)=>{h.requests.push({url,opts});return {ok:true,json:async()=>url.endsWith('/end')?{events:[{cursor:1,role:'user',message:'Call me Ammu',event_id:1}]}:{sessionId:'id',sessionKey:'key'}};};
 await h.start('nilan',{memory:'saved-context',onTranscript:e=>recorded.push(e),onMemoryFinish:()=>finished=true});assert.equal(JSON.parse(h.requests[0].opts.body).memory,'saved-context');h.api.end();await h.api.waitForEnd();assert.equal(recorded[0].message,'Call me Ammu');assert.equal(finished,true);assert.equal(JSON.parse(h.requests.at(-1).opts.body).memory,undefined);
});

test('typed video messages target the current preview and preserve session memory boundaries',async()=>{
 const h=harness();await h.start('nilan',{memory:'initial context'});await h.api.sendText(' Continue our plan ');const req=h.requests.at(-1),body=JSON.parse(req.opts.body);assert.ok(req.url.endsWith('/message'));assert.equal(body.text,'Continue our plan');assert.equal(body.voice,'nilan');assert.equal(body.memory,undefined);assert.ok(body.previewId);h.api.end();await assert.rejects(h.api.sendText('after end'));
});

test('transport reconnects and lost quality replace stale speaking labels until recovery',async()=>{
 const h=harness();await h.start('nilan');h.live.handlers.speak();assert.equal(h.states.at(-1).status,'Nilan is speaking…');h.live.handlers.state('reconnecting');assert.match(h.states.at(-1).status,/reconnecting/);h.live.handlers.speak();assert.match(h.states.at(-1).status,/reconnecting/);h.live.handlers.state('active');assert.equal(h.states.at(-1).status,'Nilan is speaking…');h.live.handlers.quality('lost');assert.match(h.states.at(-1).status,/reconnecting/);h.live.handlers.quality('good');assert.equal(h.states.at(-1).status,'Nilan is speaking…');h.api.end();
});
test('a temporary heartbeat failure retries without killing media, and probes never overlap',async()=>{
 const h=harness();let clock=0,release,attempts=0;h.context.Date={now:()=>clock};await h.start();const heartbeat=[...h.intervals.values()].at(-1);
 h.context.fetch=async(url)=>{if(url.endsWith('/heartbeat')){attempts++;return new Promise(r=>release=r);}return {ok:true,json:async()=>({})};};
 const first=heartbeat();await heartbeat();assert.equal(attempts,1);release({ok:false,status:503,json:async()=>({})});await first;assert.equal(h.ended,0);assert.match(h.states.at(-1).status,/reconnecting/);
 h.context.fetch=async()=>({ok:true,json:async()=>({})});clock=10000;await heartbeat();assert.equal(h.ended,0);assert.equal(h.states.at(-1).status,'Listening…');h.api.end();
});
test('fatal heartbeat saves final transcript and ends promptly; prolonged network loss also ends',async()=>{
 for(const fatal of [false,true]){const h=harness(),seen=[];let clock=0;h.context.Date={now:()=>clock};await h.start('nilan',{onTranscript:e=>seen.push(e)});const heartbeat=[...h.intervals.values()].at(-1);clock=31000;
 h.context.fetch=async url=>{if(url.endsWith('/heartbeat')){if(!fatal)throw Error('network');return {ok:false,status:410,json:async()=>({error:'The video voice connection ended.',events:[{cursor:1,role:'agent',message:'final reply'}]})};}return {ok:true,json:async()=>({})};};await heartbeat();assert.equal(h.states.at(-1).active,false);assert.equal(h.ended,1);if(fatal){assert.equal(seen[0].message,'final reply');assert.equal(h.states.at(-1).status,'The video voice connection ended.');}}
});
test('media buffering and blocked playback do not masquerade as speaking; End removes listeners',async()=>{
 const h=harness();await h.start('nilan');h.live.handlers.speak();h.mediaEvents.waiting();assert.equal(h.states.at(-1).status,'Buffering video…');h.mediaEvents.playing();assert.equal(h.states.at(-1).status,'Nilan is speaking…');h.mediaEvents.pause();assert.match(h.states.at(-1).status,/Playback paused/);h.api.resume();await Promise.resolve();assert.equal(h.states.at(-1).status,'Nilan is speaking…');h.api.end();assert.equal(Object.keys(h.mediaEvents).length,0);
});
