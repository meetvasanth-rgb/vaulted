(() => {
  'use strict';
  let current=null;
  function release(s) {
    clearTimeout(s.limit);clearInterval(s.tick);clearInterval(s.guard);clearInterval(s.waveTick);
    s.stream?.getTracks().forEach(t=>t.stop());
    s.context?.close().catch(()=>{});s.context=null;
  }
  function cancel(reason='') {
    const s=current;if(!s)return;current=null;s.abort.abort();s.chunks=[];
    if(s.recorder?.state!=='inactive'){try{s.recorder?.stop();}catch(_){}}
    release(s);s.onState({active:false,phase:'idle',status:reason});
  }
  function state(s,phase,status) {if(current===s){s.phase=phase;s.onState({active:true,phase,status,elapsed:Math.min(60,Math.floor((Date.now()-s.started)/1000))});}}
  async function start(options) {
    if(current)return;
    if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder)throw new Error('Voice recording is not supported on this device. You can use live voice instead.');
    const s=current={...options,chunks:[],abort:new AbortController(),started:Date.now(),phase:'permission'};
    state(s,'permission','Allow microphone access');
    s.guard=setInterval(()=>{if(current===s&&!s.canContinue())cancel();},500);
    try {
      const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true}});
      if(current!==s||!s.canContinue()){stream.getTracks().forEach(t=>t.stop());if(current===s)cancel();return;}
      s.stream=stream;
      const mime=['audio/webm;codecs=opus','audio/mp4','audio/webm','audio/ogg;codecs=opus'].find(t=>MediaRecorder.isTypeSupported(t));
      s.recorder=new MediaRecorder(stream,mime?{mimeType:mime}:undefined);s.mime=(s.recorder.mimeType||mime||'audio/webm').split(';')[0];
      s.stopped=new Promise(resolve=>s.resolveStopped=resolve);
      s.recorder.ondataavailable=event=>{if(current!==s||!event.data.size)return;s.chunks.push(event.data);if(s.chunks.reduce((n,b)=>n+b.size,0)>5*1024*1024)cancel('Recording is too large. Please try a shorter message.');};
      s.recorder.onstop=()=>{s.durationMs=Date.now()-s.started;s.resolveStopped();};
      s.recorder.onerror=()=>cancel('Recording was interrupted. Please try again.');
      s.started=Date.now();s.recorder.start(250);state(s,'recording','Recording');
      s.tick=setInterval(()=>state(s,s.phase,s.phase==='recording'?'Recording':'Recording stopped'),1000);
      s.limit=setTimeout(()=>{void stop();},60000);
      const Audio=window.AudioContext||window.webkitAudioContext;
      if(Audio) {
        try {
          s.context=new Audio();await s.context.resume();
          if(current!==s){release(s);return;}
          const analyser=s.context.createAnalyser();analyser.fftSize=128;s.context.createMediaStreamSource(stream).connect(analyser);const bins=new Uint8Array(analyser.frequencyBinCount);
          s.waveTick=setInterval(()=>{if(current!==s||s.phase!=='recording')return;analyser.getByteFrequencyData(bins);s.onLevels?.(Array.from({length:24},(_,i)=>Math.max(.08,bins[Math.floor(i*bins.length/24)]/255)));},100);
        }catch(_){}
      }
    }catch(error){if(current===s)cancel(error.name==='NotAllowedError'?'Microphone permission was not granted.':error.name==='NotFoundError'?'No microphone was found.':'Recording could not start. Please try again.');}
  }
  async function stop() {
    const s=current;if(!s||!s.recorder||s.phase!=='recording')return;
    state(s,'stopping','Stopping recording…');clearTimeout(s.limit);clearInterval(s.tick);
    if(s.recorder.state!=='inactive')s.recorder.stop();
    await s.stopped;release(s);
    if(current===s)state(s,'ready','Recording stopped');
  }
  async function send() {
    const s=current;if(!s||!['recording','ready'].includes(s.phase))return;
    if(s.phase==='recording')await stop();
    if(current!==s)return;
    if(!s.canContinue()){cancel();return;}
    const blob=new Blob(s.chunks,{type:s.mime});
    if(s.durationMs<500||!blob.size){cancel('Vaisha did not catch that. Please try again.');return;}
    if(blob.size>5*1024*1024){cancel('Recording is too large. Please try again.');return;}
    state(s,'processing','Transcribing…');
    s.limit=setTimeout(()=>cancel('Voice input took too long. Please try again.'),60000);
    try {
      const audio=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error('Voice could not be read.'));reader.readAsDataURL(blob);});
      if(current!==s||!s.canContinue()){if(current===s)cancel();return;}
      const response=await fetch('/api/vaisha/transcribe',{method:'POST',credentials:'same-origin',signal:s.abort.signal,headers:{'Content-Type':'application/json','X-Vaultlix-Account':s.credentials.accountId,'X-Vaultlix-Session':s.credentials.sessionToken},body:JSON.stringify({...s.credentials,audio,durationMs:Math.min(65000,s.durationMs)})});
      const result=await response.json().catch(()=>({}));if(current!==s)return;
      if(!response.ok||typeof result.text!=='string')throw new Error(result.error||'Vaisha could not transcribe that. Please try again.');
      if(!s.canContinue()){cancel();return;}
      const text=result.text;cancel();s.onTranscript(text);
    }catch(error){if(current===s)cancel(error.message||'Voice input failed. Please try again.');}
  }
  document.addEventListener('visibilitychange',()=>{if(document.hidden)cancel();});
  window.addEventListener('pagehide',()=>cancel());
  window.VaultlixVaishaDictation={start,stop,send,cancel};
})();
