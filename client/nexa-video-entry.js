import {AvatarSession,consumeSession,AvatarEvent} from '@runwayml/avatars';
import {createVideoCallControls} from './nexa-video-controls.js';
let current=null,closing=null;
function awake(active){try{window.VaultlixAndroid?.setNexaScreenAwake?.(active);}catch{}try{window.webkit?.messageHandlers?.vaultlixCall?.postMessage({action:'nexaScreenAwake',active});}catch{}}
function post(s,action,keepalive=false,extra={}){return fetch('/api/vaisha/video/'+action,{method:'POST',cache:'no-store',credentials:'same-origin',keepalive,headers:{'Content-Type':'application/json'},body:JSON.stringify({...s.credentials,previewId:s.previewId,voice:s.voice,transcriptCursor:s.cursor,...extra,...(action==='start'?{memory:s.memory}:{})}),signal:AbortSignal.timeout(action==='start'?115000:15000)});}
function collect(s,data){for(const event of data?.events||[]){if(!Number.isSafeInteger(event.cursor)||event.cursor<=s.cursor)continue;s.cursor=event.cursor;s.onTranscript(event);}}
function end(status='Video preview ended'){
 const s=current;if(!s)return;current=null;clearInterval(s.guard);clearInterval(s.heartbeat);clearInterval(s.awakeGuard);awake(false);s.controls?.destroy();s.removeMediaListeners?.();
 const cleanup=Promise.allSettled([Promise.resolve(s.live?.end()),post(s,'end',true).then(async response=>{if(response.ok)collect(s,await response.json());}).finally(()=>s.onMemoryFinish())]);closing=cleanup;cleanup.finally(()=>{if(closing===cleanup)closing=null;});
 s.target.pause();s.target.srcObject=null;s.stream=null;if(s.audio){s.audio.pause();s.audio.srcObject=null;s.audio.remove();}s.onState({active:false,status});
}
async function start({credentials,target,canContinue,onState,voice='meera',memory='',onTranscript=()=>{},onMemoryFinish=()=>{}}){
 if(current)return;
 if(!navigator.mediaDevices?.getUserMedia)throw Error('Video preview is not supported on this device.');
 if(!['meera','nilan'].includes(voice))throw Error('Choose Mira or Nilan.');
 const name=voice==='nilan'?'Nilan':'Mira';
 const previousClose=closing;
 const s=current={credentials,target,canContinue,onState,voice,memory,onTranscript,onMemoryFinish,cursor:0,previewId:crypto.randomUUID(),muted:false};
 const update=status=>{if(current===s)onState({active:true,status:s.transportReconnecting||s.heartbeatLost||s.qualityLost?'Connection interrupted · reconnecting…':s.playbackBlocked?'Playback paused · tap Resume audio':s.buffering&&s.connected?'Buffering video…':status,muted:s.muted});};
 const resting=()=>s.speaking?name+' is speaking…':s.muted?'Microphone muted':'Listening…';s.update=update;s.resting=resting;
 const listeners={waiting:()=>{s.buffering=true;if(s.connected)update(resting());},stalled:()=>{if(target.readyState<3){s.buffering=true;if(s.connected)update(resting());}},playing:()=>{s.buffering=false;s.playbackBlocked=false;if(s.connected)update(resting());},pause:()=>{if(s.connected&&current===s){s.playbackBlocked=true;update(resting());}},error:()=>{if(current===s)end('Video playback was interrupted. Start again to continue.');}};
 for(const [event,listener] of Object.entries(listeners))target.addEventListener?.(event,listener);s.removeMediaListeners=()=>{for(const [event,listener] of Object.entries(listeners))target.removeEventListener?.(event,listener);};
 s.controls=createVideoCallControls(target.closest('.nexa-video-preview'));
 target.muted=false;
 awake(true);s.awakeGuard=setInterval(()=>{if(current===s)awake(true);},10000);
 s.guard=setInterval(()=>{if(current===s&&!canContinue())end();},500);
 update('Preparing '+name+' video…');
 try{
  // Prompt while the user gesture is fresh. The SDK owns the eventual call track.
  const mic=await navigator.mediaDevices.getUserMedia({audio:true,video:false});mic.getTracks().forEach(t=>t.stop());
  if(current!==s||!canContinue())return;
  if(previousClose){update('Closing the previous video…');await previousClose;if(current!==s||!canContinue())return;update('Preparing '+name+' video…');}
  const response=await post(s,'start');const connection=await response.json();
  if(!response.ok)throw Error(connection.error||'Video could not start.');
  if(current!==s||!canContinue()){void post(s,'end',true).catch(()=>{});return;}
  s.lastHeartbeat=Date.now();s.heartbeatBusy=false;
  s.heartbeat=setInterval(async()=>{
   if(s.heartbeatBusy||current!==s)return;s.heartbeatBusy=true;
   try{const r=await post(s,'heartbeat');if(current!==s)return;const data=await r.json();collect(s,data);
    if(r.ok){s.lastHeartbeat=Date.now();if(s.heartbeatLost){s.heartbeatLost=false;update(resting());}}
    else if([401,403,404,410].includes(r.status))end(data.error||'Video conversation ended. Start again to continue.');
    else throw Error('Temporary connection failure');
   }catch{if(current===s){s.heartbeatLost=true;update(resting());if(Date.now()-s.lastHeartbeat>=30000)end('Video connection was interrupted. Start again to continue.');}}
   finally{s.heartbeatBusy=false;}
  },5000);
  update('Connecting live video…');
  const grant=await consumeSession(connection);
  if(current!==s||!canContinue()){void post(s,'end',true).catch(()=>{});return;}
  // Present both incoming tracks in one media element so the browser can sync them.
  // A muted SDK sink prevents its separate autoplay audio from duplicating output.
  const live=new AvatarSession(connection.sessionId);s.live=live;
  s.stream=new MediaStream();target.srcObject=s.stream;
  const bindTrack=track=>{if(current!==s)return;for(const prior of s.stream.getTracks()){if(prior.kind===track.kind)s.stream.removeTrack(prior);}s.stream.addTrack(track);target.play().catch(()=>{if(current===s){s.playbackBlocked=true;update(resting());}});};
  live.on(AvatarEvent.AvatarVideoReady,bindTrack);live.on(AvatarEvent.AvatarAudioReady,bindTrack);
  s.audio=document.createElement('audio');s.audio.autoplay=true;s.audio.muted=true;s.audio.hidden=true;live.attachAudio(s.audio);
  live.on(AvatarEvent.AvatarSpeechStarted,()=>{s.speaking=true;update(resting());});
  live.on(AvatarEvent.AvatarSpeechEnded,()=>{s.speaking=false;update(resting());});
  live.on(AvatarEvent.ConnectionQualityChanged,quality=>{s.qualityLost=quality==='lost';update(resting());});
  live.on(AvatarEvent.Error,()=>{if(current===s)end('Video connection interrupted. Please try again.');});
  live.on(AvatarEvent.StateChanged,state=>{if(current!==s)return;if(['ended','error'].includes(state)){end('Video connection ended. Start again to continue.');return;}if(state==='reconnecting'){s.transportReconnecting=true;s.speaking=false;update(resting());}else if(state==='active'){s.transportReconnecting=false;update(resting());}});
  await live._connect(grant.url,grant.token,{audio:true,video:false});
  if(current!==s||!canContinue()){await live.end();void post(s,'end',true).catch(()=>{});return;}
  s.connected=true;update('Connected · Speak to '+name);
 }catch(error){if(current===s)end(error.name==='NotAllowedError'?'Microphone permission was not granted.':error.message||'Video could not connect.');}
 finally{if(current===s&&!canContinue())end();}
}
async function sendText(text){const s=current;if(!s?.live||typeof text!=='string'||!text.trim()||text.length>4000)throw Error('Wait until the video connects, then send again.');const r=await post(s,'message',false,{text:text.trim()});const data=await r.json();if(!r.ok||current!==s)throw Error(data.error||'Message could not be sent.');return true;}
async function mute(){const s=current;if(!s?.live)return;try{await s.live.mic.toggle();if(current!==s)return;s.muted=!s.live.mic.isEnabled;s.onState({active:true,muted:s.muted,status:s.muted?'Microphone muted':'Listening…'});}catch{if(current===s)end('Microphone could not be changed.');}}
function resume(){const s=current;if(!s)return;s.target.play().then(()=>{if(current===s){s.playbackBlocked=false;s.buffering=false;s.update(s.resting());}}).catch(()=>{if(current===s){s.playbackBlocked=true;s.update(s.resting());}});s.controls?.show();}
document.addEventListener('visibilitychange',()=>{if(document.hidden)end('Video ended while the app was in the background');});
window.addEventListener('pagehide',()=>end());
window.VaultlixNexaVideo={start,end,mute,resume,sendText,waitForEnd:()=>closing||Promise.resolve()};
