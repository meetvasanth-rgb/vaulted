// Live audio is handled by the official ElevenLabs SDK. Credentials are sent
// only to Vaultlix's relay in its first message, never in a URL or to ElevenLabs.
export function createVoiceController(Conversation){
  let current=null,closing=null;
  function keepScreenAwake(active){
    try{window.VaultlixAndroid?.setNexaScreenAwake?.(active);}catch(_){}
    try{window.webkit?.messageHandlers?.vaultlixCall?.postMessage({action:'nexaScreenAwake',active});}catch(_){}
  }
  function end(reason='Voice ended'){
    const s=current;if(!s)return;current=null;
    clearTimeout(s.connectTimer);clearInterval(s.guard);clearInterval(s.awakeGuard);keepScreenAwake(false);
    // The pinned SDK build closes pending handshakes and releases late mic tracks on abort.
    s.abort.abort();const cleanup=Promise.resolve(s.conversation?.endSession()).catch(()=>{});closing=cleanup;cleanup.finally(()=>{if(closing===cleanup)closing=null;});
    s.onState({active:false,status:reason});
  }
  async function start({credentials,onState,canContinue,voice='meera',memory='',onTranscript=()=>{}}){
    if(current)return;
    if(!navigator.mediaDevices?.getUserMedia)throw Error('Live voice is not supported on this device.');
    const s=current={onState,muted:false,abort:new AbortController()};
    const update=status=>{if(current===s)onState({active:true,muted:s.muted,status});};
    update(voice==='meera'?'Connecting to Mira · Tamil & English':'Connecting to Nilan');
    keepScreenAwake(true);
    s.awakeGuard=setInterval(()=>{if(current===s)keepScreenAwake(true);},10000);
    s.guard=setInterval(()=>{if(current===s&&!canContinue())end('Voice ended');},500);
    s.connectTimer=setTimeout(()=>{if(current===s)end('Voice connection timed out. Please try again.');},45000);
    try{
      const url=new URL('/ws/vaisha-voice',window.location.href);url.protocol=url.protocol==='https:'?'wss:':'ws:';
      const conversation=await Conversation.startSession({signedUrl:url.href,connectionType:'websocket',
        libsampleratePath:'/vendor/vaisha-resampler.js',useWakeLock:true,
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
  function sendText(text){const s=current;if(!s?.conversation||typeof text!=='string'||!text.trim()||text.length>4000)return false;s.conversation.sendUserMessage(text.trim());return true;}
  function mute(){const s=current;if(!s?.conversation)return;s.muted=!s.muted;s.conversation.setMicMuted(s.muted);s.onState({active:true,muted:s.muted,status:s.muted?'Microphone muted':'Listening…'});}
  function resume(){Promise.resolve(current?.conversation?.setVolume({volume:1})).catch(()=>{});}
  document.addEventListener('visibilitychange',()=>{if(document.hidden)end('Voice ended while the app was in the background');});
  window.addEventListener('pagehide',()=>end());
  return {start,end,mute,resume,sendText,waitForEnd:()=>closing||Promise.resolve()};
}
