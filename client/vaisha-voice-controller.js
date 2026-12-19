// The native transport owns microphone, playback and network while the WebView
// is suspended. It still uses the same authenticated Vaultlix voice relay.
export function createNativeVoiceController(){
  let session=null;
  const available=()=>window.__vaultlixNexaBackgroundVoice===true||window.VaultlixAndroid?.supportsNativeNexaVoice?.()===true;
  function command(action,body={}){
    const payload=JSON.stringify({action,...body});
    if(window.VaultlixAndroid?.nexaVoice)window.VaultlixAndroid.nexaVoice(payload);
    else window.webkit?.messageHandlers?.vaultlixCall?.postMessage({action:'nexaVoice',payload});
  }
  function end(){const s=session;if(!s)return;session=null;clearInterval(s.guard);command('end',{id:s.id});s.onState({active:false,status:'Voice ended'});}
  function start({credentials,voice='meera',memory='',onState,onTranscript=()=>{},canContinue}){
    if(session)return;
    const s=session={id:crypto.randomUUID(),onState,onTranscript,canContinue,seen:new Map(),muted:false};
    onState({active:true,status:'Connecting…',muted:false});
    s.guard=setInterval(()=>{if(session===s&&!canContinue())end();},500);
    try{command('start',{id:s.id,accountId:credentials.accountId,sessionToken:credentials.sessionToken,voice,memory});}catch(_){end();throw Error('Native voice could not start.');}
  }
  window.addEventListener('vaultlix:nexa-voice',event=>{
    const s=session,d=event.detail;if(!s||d?.id!==s.id)return;
    if(!s.canContinue()){end();return;}
    if(d.state==='ended'||d.state==='error'){session=null;clearInterval(s.guard);s.onState({active:false,status:d.state==='error'?'Voice was interrupted. Please reconnect.':'Voice ended'});return;}
    if(d.role==='user'||d.role==='agent'){
      const key=typeof d.eventId==='number'?`${d.role}:${d.eventId}`:null;
      if(!key||s.seen.get(key)!==d.text){
        if(key){s.seen.set(key,d.text);if(s.seen.size>256)s.seen.delete(s.seen.keys().next().value);}
        s.onTranscript({role:d.role,message:d.text,event_id:d.eventId});
      }
    }
    if(d.state)s.onState({active:true,muted:s.muted,status:s.muted?'Microphone muted':d.state==='speaking'?'Nexa is speaking…':d.state==='connected'?'Connected · You can speak now':'Listening…'});
  });
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&session)command('sync',{id:session.id});});
  window.addEventListener('beforeunload',end);
  return {available,start,end,get active(){return !!session;},mute(){if(!session)return;session.muted=!session.muted;command('mute',{id:session.id,muted:session.muted});session.onState({active:true,muted:session.muted,status:session.muted?'Microphone muted':'Listening…'});},resume(){if(session)command('resume',{id:session.id});}};
}

// Browser audio uses the official ElevenLabs SDK; supported wrappers use native audio. Credentials are sent
// only to Vaultlix's relay in its first message, never in a URL or to ElevenLabs.
export function createVoiceController(Conversation){
  const native=createNativeVoiceController();
  let current=null;
  function end(reason='Voice ended'){
    native.end();
    const s=current;if(!s)return;current=null;
    clearTimeout(s.connectTimer);clearInterval(s.guard);
    // The pinned SDK build closes pending handshakes and releases late mic tracks on abort.
    s.abort.abort();Promise.resolve(s.conversation?.endSession()).catch(()=>{});
    s.onState({active:false,status:reason});
  }
  async function start({credentials,onState,canContinue,voice='meera',memory='',onTranscript=()=>{}}){
    if(current||native.active)return;
    if(native.available())return native.start({credentials,onState,canContinue,voice,memory,onTranscript});
    if(!navigator.mediaDevices?.getUserMedia)throw Error('Live voice is not supported on this device.');
    const s=current={onState,muted:false,abort:new AbortController()};
    const update=status=>{if(current===s)onState({active:true,muted:s.muted,status});};
    update(voice==='meera'?'Connecting to Mira · Tamil & English':'Connecting to Nilan');
    s.guard=setInterval(()=>{if(current===s&&!canContinue())end('Voice ended');},500);
    s.connectTimer=setTimeout(()=>{if(current===s)end('Voice connection timed out. Please try again.');},45000);
    try{
      const url=new URL('/ws/vaisha-voice',window.location.href);url.protocol=url.protocol==='https:'?'wss:':'ws:';
      const conversation=await Conversation.startSession({signedUrl:url.href,connectionType:'websocket',
        libsampleratePath:'/vendor/vaisha-resampler.js',useWakeLock:false,
        dynamicVariables:{vaultlix_account:credentials.accountId,vaultlix_session:credentials.sessionToken,vaultlix_voice:voice,vaultlix_memory:memory},
        // The SDK owns tracks and releases them if connection setup fails.
        onConnect:()=>{if(current===s){clearTimeout(s.connectTimer);update('Connected · You can speak now');}},
        onMessage:message=>{if(current===s&&canContinue())onTranscript(message);},
        onAgentResponseCorrection:message=>{if(current===s&&canContinue())onTranscript({role:'agent',message:message.corrected_agent_response,event_id:message.event_id});},
        onModeChange:mode=>update(s.muted?'Microphone muted':mode.mode==='speaking'?'Nexa is speaking…':'Listening…'),
        onDisconnect:details=>{if(current===s)end(details?.closeReason||'Voice ended');},
        onError:()=>{if(current===s)end('Voice was interrupted. Please start again.');},
        signal:s.abort.signal,
      });
      if(current!==s||!canContinue()){await conversation.endSession();if(current===s)end();return;}
      s.conversation=conversation;
    }catch(error){if(current===s)end(error.name==='NotAllowedError'?'Microphone permission was not granted.':error.name==='NotFoundError'?'No microphone was found.':error.closeReason||'Voice could not connect. Please try again.');}
  }
  function mute(){if(native.active)return native.mute();const s=current;if(!s?.conversation)return;s.muted=!s.muted;s.conversation.setMicMuted(s.muted);s.onState({active:true,muted:s.muted,status:s.muted?'Microphone muted':'Listening…'});}
  function resume(){if(native.active)return native.resume();Promise.resolve(current?.conversation?.setVolume({volume:1})).catch(()=>{});}
  document.addEventListener('visibilitychange',()=>{if(document.hidden&&!native.active)end('Voice ended while the app was in the background');});
  window.addEventListener('pagehide',()=>{if(!native.active)end();});
  return {start,end,mute,resume,get nativeActive(){return native.active;}};
}
