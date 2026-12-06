(() => {
  'use strict';
  let current=null;
  function end(reason='Voice ended') {
    const s=current;if(!s)return;current=null;
    clearTimeout(s.timer);clearTimeout(s.connectTimer);clearInterval(s.guard);s.abort.abort();
    s.stream?.getTracks().forEach(track=>track.stop());s.pc?.close();
    if(s.audio){s.audio.pause();s.audio.srcObject=null;s.audio.remove();}
    fetch('/api/vaisha/voice/end',{method:'POST',credentials:'same-origin',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify({...s.credentials,handle:s.handle})}).catch(()=>{});
    s.onState({active:false,status:reason});
  }
  async function start({credentials,onState,canContinue}) {
    if(current)return;
    if(!navigator.mediaDevices?.getUserMedia||!window.RTCPeerConnection)throw new Error('Live voice is not supported on this device.');
    const s=current={credentials,onState,handle:crypto.randomUUID(),abort:new AbortController(),muted:false};
    const update=status=>{if(current===s)onState({active:true,muted:s.muted,status});};
    update('Allow microphone access to start');
    s.guard=setInterval(()=>{if(current===s&&!canContinue())end('Voice ended');},500);
    s.connectTimer=setTimeout(()=>{if(current===s)end('Voice connection timed out. Please try again.');},45000);
    try {
      const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
      if(current!==s||!canContinue()){stream.getTracks().forEach(t=>t.stop());if(current===s)end();return;}
      s.stream=stream;update('Connecting to Vaisha…');
      const pc=s.pc=new RTCPeerConnection();
      s.audio=document.createElement('audio');s.audio.autoplay=true;s.audio.setAttribute('playsinline','');document.body.appendChild(s.audio);
      pc.ontrack=event=>{if(current!==s)return;s.audio.srcObject=event.streams[0]||new MediaStream([event.track]);s.audio.play().catch(()=>update('Tap Resume audio to hear Vaisha'));};
      stream.getTracks().forEach(track=>pc.addTrack(track,stream));
      const dc=pc.createDataChannel('oai-events');
      dc.onmessage=event=>{
        if(current!==s)return;
        try {const data=JSON.parse(event.data);
          if(data.type==='input_audio_buffer.speech_started')update('Listening…');
          else if(data.type==='response.output_audio.delta'||data.type==='response.audio.delta'||data.type==='output_audio_buffer.started')update('Vaisha is speaking…');
          else if(data.type==='response.done'||data.type==='output_audio_buffer.stopped')update(s.muted?'Microphone muted':'Listening…');
          else if(data.type==='error')end('Voice was interrupted. Please start again.');
        }catch(_){}
      };
      pc.onconnectionstatechange=()=>{
        if(current!==s)return;
        if(pc.connectionState==='connected'){clearTimeout(s.connectTimer);update(s.muted?'Microphone muted':'Connected · You can speak now');}
        else if(['failed','closed','disconnected'].includes(pc.connectionState))end('Voice disconnected');
      };
      const offer=await pc.createOffer();await pc.setLocalDescription(offer);
      if(current!==s||!canContinue()){if(current===s)end();return;}
      const response=await fetch('/api/vaisha/voice/start',{method:'POST',credentials:'same-origin',signal:s.abort.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({...credentials,handle:s.handle,sdp:pc.localDescription.sdp})});
      const result=await response.json().catch(()=>({}));
      if(current!==s)return;
      if(!response.ok||typeof result.sdp!=='string')throw new Error(result.error||'Voice could not connect. Please try again.');
      if(!canContinue()){end();return;}
      await pc.setRemoteDescription({type:'answer',sdp:result.sdp});
      if(current!==s)return;
      s.timer=setTimeout(()=>end('Five-minute voice session ended'),Math.min(300,result.maxDurationSeconds||300)*1000);
    } catch(error) {
      if(current===s)end(error.name==='NotAllowedError'?'Microphone permission was not granted.':error.name==='NotFoundError'?'No microphone was found.':error.message||'Voice could not connect.');
    }
  }
  function mute(){const s=current;if(!s?.stream)return;s.muted=!s.muted;s.stream.getAudioTracks().forEach(track=>track.enabled=!s.muted);s.onState({active:true,muted:s.muted,status:s.muted?'Microphone muted':'Listening…'});}
  function resume(){current?.audio?.play().catch(()=>{});}
  document.addEventListener('visibilitychange',()=>{if(document.hidden)end('Voice ended while the app was in the background');});
  window.addEventListener('pagehide',()=>end());
  window.VaultlixVaishaVoice={start,end,mute,resume};
})();
