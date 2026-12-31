/* Nexa is deliberately isolated from the messenger's rooms, keys and stores. */
(() => {
  'use strict';
  const MAX_USER_CHARS = 4000;
  let panel, list, composer, input, send, stop, errorBox, infoBox, statusLine;
  let bridge, owner = null, turns = [], controller = null, configured = false;
  let pendingAttachment = null, attachmentVersion = 0, readingAttachment = false, voiceActive = false, voiceModulePromise = null, dictationActive = false, dictationPhase = null, dictationModulePromise = null;
  let historyLoaded = false, conversationScriptPromise=null, liveTranscript=null, liveTextPending=false;
  let voiceMemory=null,memoryScriptPromise=null,voiceMemoryEpoch=0;
  let voiceAccessController = null, voiceStartPending = false, voiceFlow = 0;
  let videoAllowed=false,videoActive=false,videoModulePromise=null,videoVoices=['meera'];
  let generation = 0, statusController = null, paintQueued = false;
  const identity = () => bridge?.getAccount?.();
  const usable = () => {
    const account = identity();
    return account?.accountId === owner && !bridge?.isLocked?.() && panel && !panel.hidden;
  };

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function setup() {
    if (panel) return;
    const style = document.createElement('link');
    style.rel = 'stylesheet'; style.href = '/vaisha.css?v=27';
    document.head.appendChild(style);
    panel = element('section', 'vaisha-panel');
    panel.id = 'vaisha-panel'; panel.hidden = true;
    panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', 'Nexa AI chat');
    panel.innerHTML = `<header class="vaisha-head">
      <button type="button" data-action="close" aria-label="Back to chats">‹</button>
      <span class="vaisha-avatar" aria-hidden="true"><svg viewBox="0 0 40 40" aria-hidden="true"><path d="M29 7H11a6 6 0 0 0-6 6v12a6 6 0 0 0 6 6h3v5l7-5h8a6 6 0 0 0 6-6V13a6 6 0 0 0-6-6Z" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M22 11c1.3 4.8 3.2 6.7 8 8-4.8 1.3-6.7 3.2-8 8-1.3-4.8-3.2-6.7-8-8 4.8-1.3 6.7-3.2 8-8Z" fill="currentColor"/></svg></span>
      <div class="vaisha-heading"><h1>Nexa AI</h1></div>
      <button type="button" data-action="info" aria-label="About Nexa" aria-expanded="false">ⓘ</button>
      <button type="button" data-action="new" class="vaisha-new" aria-label="New chat" title="New chat"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 4 5 5M4 20l4-1 12-12-5-5L3 14v6Z"/></svg><span>New chat</span></button>

    </header>
    <div class="vaisha-info" hidden><strong>You choose what to share</strong>
      <p>Nexa can search the web for current information. Search queries are processed by OpenAI and its search providers. Source links open external websites.</p>
      <p>Text and any image or PDF you attach and send go through Vaultlix’s server to OpenAI. Original files are not kept in chat history; attach them again for further analysis. File requests do not use web search. Mira and Nilan live voice use ElevenLabs expressive speech with Claude for replies, supporting Tamil and English. Microphone audio and the spoken conversation are processed by ElevenLabs and Claude while connected. For current public information, a short search query goes through Vaultlix to OpenAI web search; source links appear in the transcript. Recent text from this Nexa conversation is shared with the live companion for continuity; original attachments are not sent to live voice or video. During live voice, Nexa keeps the screen awake. Ending voice or closing Nexa restores normal screen locking. Locking the phone or switching apps ends the voice conversation. Voice audio is not recorded by Vaultlix. Recent voice text and short summaries are saved encrypted on this device so Mira and Nilan can continue when you reconnect. Selected context is sent to ElevenLabs and Claude on reconnection; Claude also creates summaries. Text, audio and video share selected conversation context and this encrypted local memory. When you send a message during a call, it goes to that live companion and its reply is spoken. Outside a call, text replies use OpenAI; selected voice memory is included for continuity. Video audio is routed through Runway for animation; selected memory is sent to the voice provider, and video conversation text is briefly relayed through Vaultlix to save it on this device. Memory stays on this device and can be cleared with the Memory controls. Voice and video transcripts also appear in this Nexa chat history. The message-box microphone records a short draft locally; only the arrow sends it to OpenAI for transcription. The recording arrow transcribes and sends your question automatically. Cancel discards an unsent recording. Audio recordings are not saved in history. ElevenLabs and Claude process voice conversations under their own privacy policies. Nexa cannot read your private chats, hidden chats or contacts.</p>
      <p>Vaultlix does not save these AI messages to your account. Your latest 30 exchanges are saved encrypted on this device so you can return to them. App Lock hides the conversation. New chat, sign-out or Emergency Exit clears local text history and voice memory. Clearing local history or voice memory does not delete records OpenAI, ElevenLabs or Claude may retain under their policies.</p>
      <a href="https://openai.com/policies/privacy-policy/" target="_blank" rel="noopener noreferrer">OpenAI privacy policy</a>
      <a href="https://elevenlabs.io/privacy-policy" target="_blank" rel="noopener noreferrer">ElevenLabs privacy policy</a>
    </div>
    <div class="vaisha-status" role="status"></div>
    <div class="vaisha-voice-picker"><button type="button" data-action="memory" aria-expanded="false">Memory</button><label for="vaisha-voice-select">Companion</label><select id="vaisha-voice-select" aria-label="Choose companion"><option value="meera">Mira (female)</option><option value="nilan">Nilan (male)</option></select></div>
    <div class="nexa-video-launch" hidden><button type="button" data-action="video" aria-label="Start video with Mira" title="Video"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="12" height="12" rx="3"/><path d="m15 10 6-4v12l-6-4Z"/></svg><span>Video</span></button></div>
    <section class="nexa-video-preview" hidden aria-label="Mira video call">
      <video playsinline autoplay tabindex="0" aria-label="Mira live video. Tap to show or hide call controls."></video>
      <header class="nexa-video-call-top" data-video-overlay><strong>Mira</strong><span class="nexa-video-call-status" role="status">Connecting…</span><small>Camera off · Same Nexa conversation</small></header>
      <div class="nexa-video-call-controls" data-video-overlay role="group" aria-label="Video call controls">
        <button type="button" data-action="video-expand" aria-label="Expand video" title="Expand video" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5"/></svg></button>
        <button type="button" data-action="video-fit" aria-label="Fill screen (crop sides)" title="Fill screen (crop sides)" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5"/></svg></button>
        <button type="button" data-action="video-resume" aria-label="Resume audio" title="Resume audio"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m11 5-6 4H2v6h3l6 4V5Z"/><path d="M15 8a6 6 0 0 1 0 8M18 5a10 10 0 0 1 0 14"/></svg></button>
        <button type="button" data-action="video-mute" aria-label="Mute microphone" title="Mute microphone" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/><path class="vaisha-mute-slash" d="m3 3 18 18"/></svg></button>
        <button type="button" data-action="video-end" aria-label="End video call" title="End video call"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 15v-3c5-5 13-5 18 0v3a1 1 0 0 1-1 1h-4v-4M8 12v4H4a1 1 0 0 1-1-1Z"/></svg></button>
      </div>
    </section>
    <section class="vaisha-memory" hidden aria-label="Conversation memory"><strong>Shared by Mira and Nilan</strong><p>Recent conversation context is saved encrypted on this device and shared with the voice providers when you reconnect. Audio is not recorded.</p><p>Tell Mira or Nilan how to address you during conversation. Saved names and explicit “remember this” requests stay separate from recent summaries. Forgetting the latest conversation keeps these preferences; Clear all removes them.</p><p class="vaisha-memory-state" role="status"></p><div class="vaisha-memory-notes"></div><div class="vaisha-memory-actions"><button type="button" data-action="memory-forget">Forget latest conversation</button><button type="button" data-action="memory-clear">Clear all voice memory</button></div></section>
    <form class="vaisha-voice-invite" hidden aria-label="Enable live voice">
      <strong>Live voice is invite-only</strong>
      <p>Enter the one-time code shared with you to enable voice for this Vaultlix account.</p>
      <label for="vaisha-voice-code">Invitation code</label>
      <input id="vaisha-voice-code" maxlength="64" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="NEXA-XXXX-XXXX-XXXX-XXXX">
      <div><button type="submit">Enable voice</button><button type="button" data-action="voice-invite-cancel">Cancel</button></div>
      <p class="vaisha-voice-invite-status" role="status"></p>
    </form>
    <div class="vaisha-messages" aria-label="AI conversation" tabindex="0"></div>
    <div class="vaisha-attachment-preview" hidden></div>
    <div class="vaisha-voice-bar" hidden><span class="vaisha-voice-status" role="status"></span><button type="button" data-action="voice-resume" aria-label="Resume audio" title="Resume audio"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 10 7-10 7Z" fill="currentColor" stroke="none"/></svg></button><button type="button" data-action="voice-mute" aria-label="Mute microphone" title="Mute microphone" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/><path class="vaisha-mute-slash" d="m3 3 18 18"/></svg></button><button type="button" data-action="voice-end" aria-label="End voice conversation" title="End voice conversation"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 15v-3c5-5 13-5 18 0v3a1 1 0 0 1-1 1h-4v-4M8 12v4H4a1 1 0 0 1-1-1Z"/></svg></button></div>

    <div class="vaisha-error" role="alert" hidden></div>
    <form class="vaisha-composer">      <button type="button" data-action="voice" class="vaisha-live-trigger" aria-label="Start live voice with Nexa" title="Live voice"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6M8 5v14M12 3v18M16 7v10M20 9v6"/></svg></button><input type="file" id="vaisha-file" accept="image/jpeg,image/png,image/webp,application/pdf" hidden>
      <button type="button" class="vaisha-composer-icon" data-action="attach" aria-label="Attach an image or PDF" title="Image or PDF · up to 5 MB"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M4 12h16"/></svg></button>
      <label class="vaisha-sr" for="vaisha-input">Message Nexa</label>
      <textarea id="vaisha-input" rows="1" maxlength="4000" placeholder="Ask Nexa…" autocomplete="off" enterkeyhint="send"></textarea>
      <button type="button" class="vaisha-composer-icon" data-action="dictation" aria-label="Record a voice message" title="Voice input"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/></svg></button>
      <button type="submit" aria-label="Send to Nexa">↑</button>
      <button type="button" data-action="stop" hidden>Stop</button>
      <div class="vaisha-dictation-controls" hidden>
        <button type="button" class="vaisha-composer-icon" data-action="dictation-cancel" aria-label="Cancel recording"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg></button>
        <span class="vaisha-waveform" aria-hidden="true">${'<i></i>'.repeat(24)}</span>
        <span class="vaisha-recording-time">0:00</span>
        <span class="vaisha-sr vaisha-recording-status" role="status"></span>
        <button type="button" class="vaisha-record-stop vaisha-composer-icon" data-action="dictation-stop" aria-label="Stop recording"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/></svg></button>
        <button type="button" data-action="dictation-send" aria-label="Send voice message" title="Send voice message">↑</button>
      </div>
    </form>
    <footer class="vaisha-footer">AI can make mistakes. Check important information.</footer>`;
    list = panel.querySelector('.vaisha-messages');
    composer = panel.querySelector('.vaisha-composer'); input = panel.querySelector('textarea');
    composer.insertBefore(panel.querySelector('.nexa-video-launch'), composer.querySelector('[data-action=voice]'));
    send = composer.querySelector('[type="submit"]'); stop = panel.querySelector('[data-action="stop"]');
    errorBox = panel.querySelector('.vaisha-error');
    infoBox = panel.querySelector('.vaisha-info'); statusLine = panel.querySelector('.vaisha-status');
    panel.querySelector('#vaisha-file').addEventListener('change', event => selectAttachment(event.target.files[0]));
    panel.querySelector('.vaisha-voice-invite').addEventListener('submit', event => {event.preventDefault();void redeemVoiceCode();});
    composer.addEventListener('submit', event => { event.preventDefault(); submit(); });
    input.addEventListener('focus', () => { panel._updateViewport(); scrollToLatest(); });
    input.addEventListener('input', () => {
      input.style.height = 'auto'; input.style.height = `${Math.min(132, input.scrollHeight)}px`;
      updateControls();
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); }
    });
    panel.querySelector('#vaisha-voice-select').addEventListener('change',()=>updateControls());
    panel.addEventListener('click', event => {
      const action = event.target.closest('[data-action]')?.dataset.action;
      if (action === 'attach' && usable() && configured && !controller && !voiceActive) panel.querySelector('#vaisha-file').click();
      if (action === 'remove-attachment') clearAttachment();
      if (action === 'voice') void switchConversationMode('voice');
      if (action === 'video') void switchConversationMode('video');
      if (action === 'video-expand') setVideoExpanded(!panel.classList.contains('is-video-call'));
      if (action === 'video-fit') setVideoFilled(!panel.querySelector('.nexa-video-preview').classList.contains('is-filled'));
      if (action === 'video-mute') window.VaultlixNexaVideo?.mute();
      if (action === 'video-resume') window.VaultlixNexaVideo?.resume();
      if (action === 'video-end') window.VaultlixNexaVideo?.end();
      if (action === 'memory') void toggleVoiceMemory();
      if (action === 'memory-forget') forgetVoiceMemory(false);
      if (action === 'memory-clear') forgetVoiceMemory(true);
      if (action === 'voice-invite-cancel') clearVoiceInvite();
      if (action === 'dictation') void startDictation();
      if (action === 'dictation-stop') void window.VaultlixVaishaDictation?.stop();
      if (action === 'dictation-send') void window.VaultlixVaishaDictation?.send();
      if (action === 'dictation-cancel') window.VaultlixVaishaDictation?.cancel();
      if (action === 'voice-mute') (videoActive?window.VaultlixNexaVideo:window.VaultlixVaishaVoice)?.mute();
      if (action === 'voice-resume') (videoActive?window.VaultlixNexaVideo:window.VaultlixVaishaVoice)?.resume();
      if (action === 'voice-end') { window.VaultlixNexaVideo?.end(); window.VaultlixVaishaVoice?.end(); }
      if (action === 'starter' && usable() && configured && !controller && !voiceActive && !dictationActive) {
        input.value = event.target.closest('[data-prompt]').dataset.prompt;
        input.dispatchEvent(new Event('input')); input.focus();
      }
      if (action === 'close') close();
      if (action === 'new' && (!turns.length || confirm('Clear this Nexa conversation and voice memory, and start a new chat?'))) {
        voiceMemoryEpoch++;clearVoiceInvite(); window.VaultlixVaishaDictation?.cancel(); window.VaultlixNexaVideo?.end(); window.VaultlixVaishaVoice?.end(); clearAttachment(); cancelReply(); voiceMemory?.clear(); turns = []; bridge?.clearHistory?.(); errorBox.hidden = true; render();
      }
      if (action === 'stop') { cancelReply(); render(); }
      if (action === 'info') {
        setInfoOpen(infoBox.hidden);
      } else if (!infoBox.hidden && !infoBox.contains(event.target)) {
        setInfoOpen(false);
      }
    });
    panel.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      if (event.key !== 'Tab') return;
      const focusable = [...panel.querySelectorAll('button,input,textarea,a,[tabindex="0"]')]
        .filter(node => !node.disabled && node.getClientRects().length);
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    });
    document.body.appendChild(panel);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { clearVoiceInvite(); window.VaultlixVaishaDictation?.cancel(); window.VaultlixNexaVideo?.end(); window.VaultlixVaishaVoice?.end(); cancelReply(); if (panel && !panel.hidden) render(); }
    });
    const viewport = () => {
      if (!panel || panel.hidden) return;
      const followLatest = document.activeElement === input || list.scrollHeight - list.scrollTop - list.clientHeight < 90;
      const vv = window.visualViewport;
      panel.style.height = vv ? `${vv.height}px` : '';
      panel.style.top = vv ? `${vv.offsetTop}px` : '';
      panel.style.setProperty('--nexa-video-height',`${Math.max(100,Math.min(310,(vv?.height||window.innerHeight)*.28))}px`);
      if (followLatest) scrollToLatest();
    };
    window.visualViewport?.addEventListener('resize', viewport);
    window.visualViewport?.addEventListener('scroll', viewport);
    window.addEventListener('resize', viewport);
    panel._updateViewport = viewport;
    // Native keyboard resizing and a growing composer can change the message
    // area independently of visualViewport. Follow after the layout settles.
    if (window.ResizeObserver) new ResizeObserver(() => {
      if (document.activeElement === input) scrollToLatest();
    }).observe(list);
  }

  function scrollToLatest() {
    requestAnimationFrame(() => {
      if (panel && !panel.hidden) list.scrollTop = list.scrollHeight;
    });
  }

  function showError(message) { errorBox.textContent=message; errorBox.hidden=false; }
  function clearAttachment() {
    attachmentVersion++;pendingAttachment=null;readingAttachment=false;
    if (!panel) return;
    const preview=panel.querySelector('.vaisha-attachment-preview');preview.replaceChildren();preview.hidden=true;
    panel.querySelector('#vaisha-file').value='';updateControls();
  }
  async function selectAttachment(file) {
    if(!file||!usable())return;
    clearAttachment();const version=attachmentVersion;readingAttachment=true;updateControls();
    try {
      if(!file.size||file.size>5*1024*1024)throw new Error('Choose a file up to 5 MB.');
      const mime=file.type || (/\.pdf$/i.test(file.name)?'application/pdf':'');
      if(!['image/jpeg','image/png','image/webp','application/pdf'].includes(mime))throw new Error('Choose a JPEG, PNG, WebP image or PDF.');
      let data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(new Error('This file could not be read.'));reader.readAsDataURL(file);});
      data=data.replace(/^data:[^;]*;base64,/,`data:${mime};base64,`);
      let name=file.name.slice(0,180),outputMime=mime;
      if(mime!=='application/pdf') {
        const image=new Image();image.src=data;await image.decode();
        const ratio=Math.min(1,2048/Math.max(image.naturalWidth,image.naturalHeight));
        const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(image.naturalWidth*ratio));canvas.height=Math.max(1,Math.round(image.naturalHeight*ratio));
        const ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(image,0,0,canvas.width,canvas.height);
        data=canvas.toDataURL('image/jpeg',.9);outputMime='image/jpeg';name=name.replace(/\.[^.]+$/, '')+'.jpg';
      }
      if(!usable()||version!==attachmentVersion)return;
      pendingAttachment={name,mime:outputMime,data};
      const preview=panel.querySelector('.vaisha-attachment-preview');preview.hidden=false;
      if(outputMime!=='application/pdf'){const image=element('img');image.src=data;image.alt='Selected image preview';preview.appendChild(image);}
      preview.appendChild(element('span','',name));
      const remove=element('button','','Remove');remove.type='button';remove.dataset.action='remove-attachment';preview.appendChild(remove);
      errorBox.hidden=true;scrollToLatest();
    } catch(error) {if(usable()&&version===attachmentVersion)showError(error.message||'This file could not be attached.');}
    finally {if(version===attachmentVersion){readingAttachment=false;updateControls();}}
  }
  async function startDictation() {
    if(!usable()||!configured||controller||voiceActive||dictationActive)return;
    if(bridge?.hasActiveCall?.()){showError('End your current call before recording.');return;}
    try {
      if(!dictationModulePromise)dictationModulePromise=new Promise((resolve,reject)=>{const script=document.createElement('script');script.src='/vaisha-dictation.js?v=1';script.onload=resolve;script.onerror=()=>{dictationModulePromise=null;script.remove();reject(new Error('Voice input could not load. Please try again.'));};document.head.appendChild(script);});
      await dictationModulePromise;if(!usable()||voiceActive)return;
      const account=identity();errorBox.hidden=true;input.blur();
      await window.VaultlixVaishaDictation.start({credentials:{accountId:account.accountId,sessionToken:account.sessionToken},canContinue:()=>usable()&&!document.hidden&&!voiceActive&&!bridge?.hasActiveCall?.(),onState:state=>{
        dictationActive=state.active;dictationPhase=state.phase;
        composer.classList.toggle('vaisha-recording',state.active);
        panel.querySelector('.vaisha-dictation-controls').hidden=!state.active;
        panel.querySelector('.vaisha-recording-status').textContent=state.status || '';
        panel.querySelector('.vaisha-recording-time').textContent=state.phase==='processing'?'…':`${Math.floor((state.elapsed||0)/60)}:${String((state.elapsed||0)%60).padStart(2,'0')}`;
        panel.querySelector('[data-action="dictation-stop"]').disabled=state.phase!=='recording';
        const arrow=panel.querySelector('[data-action="dictation-send"]');arrow.disabled=!['recording','ready'].includes(state.phase);
        arrow.setAttribute('aria-label',state.phase==='processing'?'Processing voice message':'Send voice message');
        if(!state.active){panel.querySelectorAll('.vaisha-waveform i').forEach(bar=>bar.style.height='3px');if(state.status&&usable())showError(state.status);}
        updateControls();scrollToLatest();
      },onLevels:levels=>{if(!usable())return;panel.querySelectorAll('.vaisha-waveform i').forEach((bar,i)=>bar.style.height=`${Math.round(3+levels[i]*25)}px`);},onTranscript:text=>{
        if(!usable())return;input.value=(input.value+ (input.value?' ':'')+text).slice(0,4000);input.dispatchEvent(new Event('input'));statusLine.textContent='Sending your voice question…';void submit();
      }});
    }catch(error){if(usable())showError(error.message||'Voice input could not start.');}
  }

  function clearVoiceInvite() {
    voiceFlow++;voiceAccessController?.abort(); voiceAccessController=null; voiceStartPending=false;
    if(!panel)return;
    panel.querySelector('.vaisha-voice-invite').hidden=true;
    panel.querySelector('#vaisha-voice-code').value='';
    panel.querySelector('.vaisha-voice-invite-status').textContent='';
    panel.querySelector('.vaisha-voice-invite [type="submit"]').disabled=false;
    updateControls();
  }
  async function requestVoiceAccess(path, code) {
    voiceAccessController?.abort();
    const request=voiceAccessController=new AbortController(), account=identity();
    const timer=setTimeout(()=>request.abort(),10000);
    try {
      const response=await fetch('/api/vaisha/voice/'+path,{method:'POST',cache:'no-store',credentials:'same-origin',signal:request.signal,
        headers:{'Content-Type':'application/json'},body:JSON.stringify({accountId:account.accountId,sessionToken:account.sessionToken,...(code?{code}:{})})});
      const data=await response.json();
      if(!usable()||voiceAccessController!==request||identity()?.accountId!==account.accountId)return null;
      if(!response.ok)throw new Error(data.error||'Voice access could not be checked.');
      return data;
    } catch(error) {
      if(voiceAccessController!==request||!usable())return null;
      throw new Error(error.name==='AbortError'?'Voice access could not connect. Please try again.':error.message);
    } finally {clearTimeout(timer);if(voiceAccessController===request)voiceAccessController=null;}
  }
  async function redeemVoiceCode() {
    if(!usable()||voiceStartPending)return;
    const form=panel.querySelector('.vaisha-voice-invite'), field=panel.querySelector('#vaisha-voice-code');
    const status=form.querySelector('.vaisha-voice-invite-status'), code=field.value.trim();
    if(!code){status.textContent='Enter your invitation code.';field.focus();return;}
    const flow=++voiceFlow;voiceStartPending=true;form.querySelector('[type="submit"]').disabled=true;status.textContent='Checking your code…';updateControls();
    try {
      const data=await requestVoiceAccess('redeem',code);
      if(!data)return;
      clearVoiceInvite();statusLine.textContent='Voice enabled. Tap live voice to begin.';
    } catch(error){if(usable())status.textContent=error.message;}
    finally {if(usable()&&flow===voiceFlow){voiceStartPending=false;form.querySelector('[type="submit"]').disabled=false;updateControls();}}
  }

  function renderVoiceMemory(){
    if(!panel)return;const memory=voiceMemory?.snapshot()||{sessions:[]},sessions=memory.sessions;
    panel.querySelector('.vaisha-memory-state').textContent=sessions.length?`${sessions.length} recent conversation${sessions.length===1?'':'s'} remembered on this device.`:'No conversations remembered yet.';
    const notes=panel.querySelector('.vaisha-memory-notes');notes.replaceChildren();
    for(const text of memory.remembered||[])notes.appendChild(element('p','',`Saved request: ${text}`));
    for(const session of sessions){const note=element('p','',session.summary||'Recent voice context saved. A short summary will be prepared when available.');notes.appendChild(note);}
    panel.querySelector('[data-action="memory-forget"]').disabled=!sessions.length;
    panel.querySelector('[data-action="memory-clear"]').disabled=false;
  }
  async function ensureVoiceMemory(){
    if(!bridge?.loadVoiceMemory)return null;
    if(!window.VaultlixNexaMemory){
      if(!memoryScriptPromise)memoryScriptPromise=new Promise((resolve,reject)=>{const script=document.createElement('script');script.src='/vaisha-memory.js?v=2';script.onload=resolve;script.onerror=()=>{memoryScriptPromise=null;script.remove();reject(Error('Voice memory could not load. Please reopen Nexa.'));};document.head.appendChild(script);});
      await memoryScriptPromise;
    }
    if(!usable())return null;
    if(!voiceMemory){
      const accountBridge=bridge,memoryOwner=owner;
      voiceMemory=window.VaultlixNexaMemory.create({load:()=>accountBridge.loadVoiceMemory(),save:value=>accountBridge.saveVoiceMemory(value),clear:()=>accountBridge.clearVoiceMemory(),onError:message=>{if(usable())showError(message);},canSummarize:()=>usable()&&!document.hidden&&owner===memoryOwner,onChange:()=>{if(owner===memoryOwner&&usable())renderVoiceMemory();},summarize:async(value,signal)=>{
        const account=identity();if(!usable()||account?.accountId!==memoryOwner||document.hidden)return null;
        const response=await fetch('/api/vaisha/voice/memory/summarize',{method:'POST',credentials:'same-origin',cache:'no-store',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({...value,accountId:account.accountId,sessionToken:account.sessionToken})});
        if(!response.ok)return null;const result=await response.json();return result.summary;
      }});
    }
    const memory=voiceMemory;await memory.load();return usable()&&voiceMemory===memory?memory:null;
  }
  async function toggleVoiceMemory(){
    try{await ensureVoiceMemory();if(!usable())return;const box=panel.querySelector('.vaisha-memory');box.hidden=!box.hidden;panel.querySelector('[data-action="memory"]').setAttribute('aria-expanded',String(!box.hidden));renderVoiceMemory();}
    catch(error){if(usable())showError(error.message);}
  }
  function forgetVoiceMemory(all){
    voiceMemoryEpoch++;
    window.VaultlixNexaVideo?.end(); window.VaultlixVaishaVoice?.end();
    if(all){voiceMemory?.clear();bridge?.clearVoiceMemory?.();}else voiceMemory?.forgetLast();
    renderVoiceMemory();statusLine.textContent=all?'Voice memory cleared.':'Latest voice conversation forgotten.';
  }

  async function checkVideoAccess(){
    videoAllowed=false;panel.querySelector('.nexa-video-launch').hidden=true;
    const account=identity(),flow=voiceFlow;
    try{
      const response=await fetch('/api/vaisha/video/access',{method:'POST',cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/json'},body:JSON.stringify({accountId:account.accountId,sessionToken:account.sessionToken})});
      const result=await response.json();
      if(!usable()||identity()?.accountId!==account.accountId||flow!==voiceFlow)return;
      videoAllowed=response.ok&&result.allowed===true;videoVoices=Array.isArray(result.voices)?result.voices:['meera'];panel.querySelector('.nexa-video-launch').hidden=!videoAllowed;updateControls();
    }catch{}
  }
  function setVideoFilled(filled){
    panel.querySelector('.nexa-video-preview').classList.toggle('is-filled',filled);
    const button=panel.querySelector('[data-action="video-fit"]'),label=filled?'Fit whole video':'Fill screen (crop sides)';
    button.setAttribute('aria-pressed',String(filled));button.setAttribute('aria-label',label);button.setAttribute('title',label);
  }
  async function ensureConversationTools(){
    if(window.VaultlixNexaConversation)return;
    if(!conversationScriptPromise)conversationScriptPromise=new Promise((resolve,reject)=>{const script=document.createElement('script');script.src='/nexa-conversation.js?v=1';script.onload=resolve;script.onerror=()=>{conversationScriptPromise=null;script.remove();reject(Error('Conversation could not load. Please reopen Nexa.'));};document.head.appendChild(script);});
    await conversationScriptPromise;
  }
  function setVideoExpanded(expanded){
    panel.classList.toggle('is-video-call',expanded&&videoActive);
    const button=panel.querySelector('[data-action="video-expand"]');
    button.setAttribute('aria-pressed',String(expanded));button.setAttribute('aria-label',expanded?'Back to conversation':'Expand video');button.title=expanded?'Back to conversation':'Expand video';
    if(!expanded)scrollToLatest();
  }
  function sharedContext(memory){return window.VaultlixNexaConversation?.sharedVoiceContext(memory?.context()||'',turns)||memory?.context()||'';}
  function videoMemoryCallbacks(memory,mode='video',voice=panel.querySelector('#vaisha-voice-select').value){
    const epoch=voiceMemoryEpoch,account=owner;
    const recorder=window.VaultlixNexaConversation?.createTranscriptRecorder({getTurns:()=>turns,name:voice==='nilan'?'Nilan':'Mira',mode,sessionId:String(Date.now())});
    const valid=()=>memory===voiceMemory&&epoch===voiceMemoryEpoch&&account===owner;
    const callbacks={onTranscript:message=>{if(!valid())return;const changed=recorder?.record(message);if(!recorder||changed)memory?.record(message);if(changed){persistHistory();queueRender();}},onMemoryFinish:()=>{if(!valid())return;recorder?.finish();memory?.finish();persistHistory();if(usable())queueRender();}};
    liveTranscript=callbacks;return callbacks;
  }
  async function switchConversationMode(mode){
    if(voiceStartPending||controller||dictationActive||!usable())return;
    if(mode==='voice'&&voiceActive&&!videoActive)return;
    if(mode==='video'&&videoActive){setVideoExpanded(!panel.classList.contains('is-video-call'));return;}
    window.VaultlixVaishaVoice?.end();window.VaultlixNexaVideo?.end();
    // Both start methods await the prior microphone/relay cleanup before reconnecting.
    if(mode==='video')await startVideo();else await startVoice();
  }
  async function startVideo(){
    if(!usable()||!videoAllowed||voiceActive||voiceStartPending||controller||dictationActive||pendingAttachment)return;
    if(bridge?.hasActiveCall?.()){showError('End your current call before starting video.');return;}
    const voice=panel.querySelector('#vaisha-voice-select').value==='nilan'?'nilan':'meera',name=voice==='nilan'?'Nilan':'Mira';
    if(!videoVoices.includes(voice)){showError('Video is not available for this voice yet.');return;}
    const preview=panel.querySelector('.nexa-video-preview');preview.setAttribute('aria-label',name+' video call');preview.querySelector('strong').textContent=name;preview.querySelector('video').setAttribute('aria-label',name+' live video. Tap to show or hide call controls.');
    input.blur();setInfoOpen(false);panel.querySelector('.vaisha-memory').hidden=true;
    const flow=++voiceFlow;voiceStartPending=true;updateControls();
    let videoMemory;
    try{
      if(!videoModulePromise)videoModulePromise=new Promise((resolve,reject)=>{const script=document.createElement('script');script.src='/nexa-video.js?v=7';script.onload=resolve;script.onerror=()=>{videoModulePromise=null;script.remove();reject(Error('Video preview could not load.'));};document.head.appendChild(script);});
      await videoModulePromise;if(!usable()||flow!==voiceFlow||document.hidden)return;
      await window.VaultlixVaishaVoice?.waitForEnd?.();await window.VaultlixNexaVideo.waitForEnd();if(!usable()||flow!==voiceFlow||document.hidden)return;
      const memory=videoMemory=await ensureVoiceMemory();if(!usable()||flow!==voiceFlow||document.hidden)return;
      memory?.start();
      const account=identity();
      await window.VaultlixNexaVideo.start({voice,memory:sharedContext(memory),...videoMemoryCallbacks(memory,'video',voice),credentials:{accountId:account.accountId,sessionToken:account.sessionToken},target:panel.querySelector('.nexa-video-preview video'),canContinue:()=>usable()&&!document.hidden&&!bridge?.hasActiveCall?.(),onState:state=>{
        const wasActive=videoActive;videoActive=voiceActive=state.active;panel.classList.toggle('is-live',state.active);
        panel.classList.toggle('has-video',state.active);if(!state.active)setVideoExpanded(false);
        panel.querySelector('.nexa-video-preview').hidden=!state.active;
        list.hidden=false;
        panel.querySelector('.vaisha-voice-bar').hidden=!state.active;
        panel.querySelector('.vaisha-voice-status').textContent=state.status;
        panel.querySelector('.nexa-video-call-status').textContent=state.status;
        const voiceMute=panel.querySelector('[data-action="voice-mute"]');voiceMute.setAttribute('aria-pressed',String(!!state.muted));voiceMute.setAttribute('aria-label',state.muted?'Unmute microphone':'Mute microphone');voiceMute.classList.toggle('is-muted',!!state.muted);
        const mute=panel.querySelector('[data-action="video-mute"]');mute.classList.toggle('is-muted',!!state.muted);mute.setAttribute('aria-pressed',String(!!state.muted));mute.setAttribute('aria-label',state.muted?'Unmute microphone':'Mute microphone');mute.setAttribute('title',state.muted?'Unmute microphone':'Mute microphone');
        if(state.active&&!wasActive){setVideoFilled(false);setVideoExpanded(false);}
        if(!state.active&&usable()){statusLine.textContent=state.status;panel.querySelector('[data-action="video"]').focus({preventScroll:true});}
        updateControls();
      }});
    }catch(error){videoMemory?.finish();if(usable())showError(error.message||'Video could not start.');}
    finally{if(flow===voiceFlow){voiceStartPending=false;updateControls();}}
  }

  async function startVoice() {
    if(!usable()||!configured||controller||voiceActive||dictationActive||voiceStartPending)return;
    if(bridge?.hasActiveCall?.()){showError('End your current call before starting Nexa voice.');return;}
    if(pendingAttachment){showError('Send or remove the attachment before starting live voice.');return;}
    const flow=++voiceFlow;voiceStartPending=true;updateControls();
    try {
      const access=await requestVoiceAccess('access');
      if(!access)return;
      if(!access.configured)throw new Error('Nexa voice is temporarily unavailable.');
      if(!access.allowed){
        panel.querySelector('.vaisha-voice-invite').hidden=false;
        panel.querySelector('#vaisha-voice-code').focus();return;
      }
      panel.querySelector('.vaisha-voice-invite').hidden=true;
      if(!voiceModulePromise)voiceModulePromise=new Promise((resolve,reject)=>{const script=document.createElement('script');script.src='/vaisha-voice.js?v=10';script.onload=resolve;script.onerror=()=>{voiceModulePromise=null;script.remove();reject(new Error('Voice could not load. Please try again.'));};document.head.appendChild(script);});
      await voiceModulePromise;if(!usable()||flow!==voiceFlow||!voiceStartPending||document.hidden)return;
      await window.VaultlixVaishaVoice?.waitForEnd?.();await window.VaultlixNexaVideo?.waitForEnd?.();if(!usable()||flow!==voiceFlow||document.hidden)return;
      const memory=await ensureVoiceMemory();if(!usable()||flow!==voiceFlow||document.hidden)return;memory?.start();
      const account=identity();
      const callbacks=videoMemoryCallbacks(memory,'voice');
      await window.VaultlixVaishaVoice.start({memory:sharedContext(memory),onTranscript:callbacks.onTranscript,voice:panel.querySelector('#vaisha-voice-select').value||'meera',credentials:{accountId:account.accountId,sessionToken:account.sessionToken},canContinue:()=>usable()&&!document.hidden&&!bridge?.hasActiveCall?.(),onState:state=>{
        voiceActive=state.active;panel.classList.toggle('is-live',state.active);
        if(!state.active)callbacks.onMemoryFinish();
        const bar=panel.querySelector('.vaisha-voice-bar');bar.hidden=!state.active;
        panel.querySelector('.vaisha-voice-status').textContent=state.status;
        const mute=panel.querySelector('[data-action="voice-mute"]');mute.classList.toggle('is-muted',!!state.muted);mute.setAttribute('aria-label',state.muted?'Unmute microphone':'Mute microphone');mute.setAttribute('title',state.muted?'Unmute microphone':'Mute microphone');mute.setAttribute('aria-pressed',String(!!state.muted));
        if(!state.active&&usable())statusLine.textContent=state.status;
        updateControls();
      }});
    }catch(error){if(usable())showError(error.message||'Voice could not start.');}
    finally {if(flow===voiceFlow){voiceStartPending=false;if(panel)updateControls();}}
  }

  function setInfoOpen(open) {
    infoBox.hidden = !open;
    panel.querySelector('.vaisha-head [data-action="info"]').setAttribute('aria-expanded', String(open));
  }

  function updateControls() {
    const videoChoice=panel.querySelector('#vaisha-voice-select').value||'meera',name=videoChoice==='nilan'?'Nilan':'Mira';
    const busy=voiceStartPending||!!controller||dictationActive||liveTextPending;
    const videoButton=panel.querySelector('[data-action="video"]');
    videoButton.setAttribute('aria-label',videoActive?'Expand video':'Start video with '+name);
    videoButton.disabled=!videoVoices.includes(videoChoice)||busy||(!videoActive&&!!pendingAttachment);
    panel.querySelector('#vaisha-voice-select').disabled=voiceStartPending||voiceActive;
    input.disabled=busy||!configured;
    input.placeholder=voiceActive?'Message '+name+'…':'Ask Nexa…';
    panel.querySelector('[data-action="attach"]').disabled=busy||!configured||voiceActive||readingAttachment;
    panel.querySelector('[data-action="voice"]').disabled=busy||!configured||readingAttachment||!!pendingAttachment||(voiceActive&&!videoActive);
    panel.querySelector('[data-action="voice"]').setAttribute('aria-label',videoActive?'Switch to voice':'Start voice with '+name);
    panel.querySelector('[data-action="dictation"]').disabled=busy||!configured||voiceActive||readingAttachment||!!pendingAttachment;
    panel.querySelectorAll('[data-action="starter"]').forEach(button=>button.disabled=busy||!configured||voiceActive);
    const hasMessage=!!input.value.trim()||!!pendingAttachment;
    send.hidden=!!controller||!hasMessage||dictationActive;
    panel.querySelector('[data-action="dictation"]').hidden=!!controller||hasMessage||voiceActive||dictationActive;
    stop.hidden=!controller;
    send.disabled=busy||!usable()||!configured||!hasMessage||readingAttachment;
  }

  function safeLink(url, label) {
    if (typeof url !== 'string' || url.length > 2048) return null;
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    const link = element('a', '', label || parsed.hostname);
    link.href = parsed.href; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.referrerPolicy = 'no-referrer';
    return link;
  }

  // Construct only known DOM nodes. Never insert model text as HTML.
  function appendInline(parent, text, citations, depth = 0) {
    if (depth > 4) { parent.appendChild(document.createTextNode(text)); return; }
    const tokens = /\uE000(\d+)\uE001|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|`([^`\n]+)`|\*([^*\n]+)\*/g;
    let last = 0, match;
    while ((match = tokens.exec(text))) {
      parent.appendChild(document.createTextNode(text.slice(last, match.index)));
      let node;
      if (match[1] !== undefined) {
        const c = citations[Number(match[1])];
        if (c) {
          const number = [...new Set(citations.map(item => item.url))].indexOf(c.url) + 1;
          node = safeLink(c.url, `[${number}]`);
          if (node) { node.className = 'vaisha-citation'; node.title = c.title || c.url; node.setAttribute('aria-label', `Source ${number}: ${c.title || c.url}`); }
        }
      } else if (match[2]) node = safeLink(match[3], match[2]);
      else {
        node = element(match[4] ? 'strong' : match[5] ? 'code' : 'em');
        if (match[5]) node.textContent = match[5];
        else appendInline(node, match[4] || match[6], citations, depth + 1);
      }
      parent.appendChild(node || document.createTextNode(match[0]));
      last = tokens.lastIndex;
    }
    parent.appendChild(document.createTextNode(text.slice(last)));
  }

  function renderRichText(text, citations) {
    const body = element('div', 'vaisha-reply-text');
    let cursor = 0, marked = '';
    // Citation offsets refer to the raw, unformatted provider text.
    for (const {c,index} of citations.map((c,index)=>({c,index})).sort((a,b)=>a.c.start-b.c.start)) {
      if (c.start < cursor || c.end > text.length || !safeLink(c.url,c.title)) continue;
      marked += text.slice(cursor,c.start);
      const original = text.slice(c.start,c.end);
      // Provider citation markers are replaced; cited prose itself is preserved.
      if (!/[\uE200-\uE2FF]|\[(?:\d+|[^\]]+)\]\(https?:/.test(original)) marked += original;
      marked += `\uE000${index}\uE001`;
      cursor = c.end;
    }
    marked += text.slice(cursor);
    // Hide unfinished/internal provider markers until their annotation arrives.
    marked = marked.replace(/\uE200[^\uE201]*\uE201/g, '').replace(/\uE200[^\uE201]*$/g, '');
    marked = marked.replace(/```vaisha-weather[\s\S]*?(?:```|$)/g,'');
    const lines = marked.replace(/\r\n/g,'\n').split('\n');
    let paragraph = [], listNode = null, code = null, codeLines = [], orderedNext = 1;
    const flush = () => {
      if (paragraph.length) { const p=element('p'); appendInline(p,paragraph.join('\n'),citations);body.appendChild(p);paragraph=[]; }
    };
    for (const line of lines) {
      if (/^\s*```/.test(line)) {
        flush(); listNode=null; orderedNext=1;
        if (code) { code.textContent=codeLines.join('\n');code=null;codeLines=[]; }
        else { const pre=element('pre');code=element('code');pre.appendChild(code);body.appendChild(pre); }
        continue;
      }
      if (code) { codeLines.push(line); continue; }
      if (!line.trim()) { flush();listNode=null;continue; }
      const heading=/^#{1,6}\s+(.+)$/.exec(line);
      const item=/^\s*(?:([-*•])|(\d+)[.)])\s+(.+)$/.exec(line);
      if (heading) { flush();listNode=null;orderedNext=1;const h=element('h3');appendInline(h,heading[1],citations);body.appendChild(h); }
      else if (item) {
        flush();const tag=item[1]?'ul':'ol';
        if (!listNode || listNode.tagName.toLowerCase()!==tag) {
          listNode=element(tag);
          if (tag==='ol') {
            const supplied = Math.min(10000,Number(item[2]) || 1);
            // Loose lists may have explanatory paragraphs between points.
            // Preserve explicit numbers and continue Markdown's repeated 1s.
            orderedNext = supplied === 1 ? orderedNext : supplied;
            listNode.setAttribute('start',String(orderedNext));
          } else orderedNext=1;
          body.appendChild(listNode);
        }
        const li=element('li');appendInline(li,item[3],citations);listNode.appendChild(li);
        if (tag==='ol') orderedNext++;
      } else { if (listNode) listNode=null;paragraph.push(line); }
    }
    if (code) code.textContent=codeLines.join('\n');
    flush();return body;
  }

  function normalizeWeatherCard(value) {
    if(!value||typeof value.city!=='string'||!value.city.trim()||value.city.length>100||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value.observedAt||'')||!safeLink(value.sourceUrl,''))return null;
    const allowed=['clear','partly_cloudy','cloudy','rain','thunderstorm','snow','fog'];
    const num=(v,min,max)=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max?v:null;
    if(num(value.temperature,-90,65)===null||!allowed.includes(value.condition))return null;
    return {city:value.city,observedAt:value.observedAt,condition:value.condition,temperature:value.temperature,high:num(value.high,-90,65),low:num(value.low,-90,65),rain:num(value.rain,0,100),wind:num(value.wind,0,400),humidity:num(value.humidity,0,100),sunset:/^\d{2}:\d{2}$/.test(value.sunset||'')?value.sunset:null,sourceUrl:value.sourceUrl,
      hours:(Array.isArray(value.hours)?value.hours:[]).slice(0,6).filter(h=>h&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(h.time||'')&&num(h.temperature,-90,65)!==null&&allowed.includes(h.condition)).map(h=>({time:h.time,temperature:h.temperature,condition:h.condition}))};
  }
  function weatherCondition(code,night=false) {
    return {clear:[night?'🌙':'☀️','Clear'],partly_cloudy:['🌤️','Partly cloudy'],cloudy:['☁️','Cloudy'],rain:['🌧️','Rain'],thunderstorm:['⛈️','Thunderstorms'],snow:['🌨️','Snow'],fog:['🌫️','Fog']}[code] || ['🌡️','Weather'];
  }
  function renderWeatherCard(weather) {
    const card=element('section','vaisha-weather');card.setAttribute('aria-label',`Weather in ${weather.city}`);
    card.appendChild(element('h3','',weather.city));
    card.appendChild(element('p','vaisha-weather-time',`As of ${weather.observedAt.replace('T',' · ')} · local time`));
    const hero=element('div','vaisha-weather-hero');
    const temperature=element('strong','',`${Math.round(weather.temperature)}°C`);
    const condition=weatherCondition(weather.condition,!!weather.sunset&&weather.observedAt.slice(11)>=weather.sunset),icon=element('span','vaisha-weather-icon',condition[0]);icon.setAttribute('aria-hidden','true');
    hero.append(temperature,icon);card.appendChild(hero);
    card.appendChild(element('p','vaisha-weather-condition',condition[1]));
    if(weather.high!==null&&weather.low!==null)card.appendChild(element('p','vaisha-weather-range',`High ${Math.round(weather.high)}° · Low ${Math.round(weather.low)}°`));
    const metrics=element('div','vaisha-weather-metrics');
    for(const [label,value] of [['Rain chance',weather.rain===null?null:`${Math.round(weather.rain)}%`],['Wind',weather.wind===null?null:`${Math.round(weather.wind)} km/h`],['Humidity',weather.humidity===null?null:`${Math.round(weather.humidity)}%`],['Sunset',weather.sunset]]) {
      if(value===null)continue;const cell=element('div');cell.append(element('span','',label),element('strong','',value));metrics.appendChild(cell);
    }
    if(metrics.children.length)card.appendChild(metrics);
    if(weather.hours.length) {
      card.appendChild(element('p','vaisha-weather-hour-label','Hourly forecast · local time'));
      const hours=element('div','vaisha-weather-hours');hours.tabIndex=0;hours.setAttribute('aria-label','Hourly forecast');
      for(const hour of weather.hours) {
        const cell=element('div','vaisha-weather-hour'),cond=weatherCondition(hour.condition,!!weather.sunset&&(hour.time.slice(11)>=weather.sunset||hour.time.slice(0,10)>weather.observedAt.slice(0,10)&&hour.time.slice(11)<'06:00'));
        cell.append(element('span','',hour.time.slice(11)),element('span','vaisha-weather-hour-icon',cond[0]),element('strong','',`${Math.round(hour.temperature)}°`));
        cell.setAttribute('aria-label',`${hour.time.slice(11)}: ${Math.round(hour.temperature)} degrees Celsius, ${cond[1]}`);hours.appendChild(cell);
      }
      card.appendChild(hours);
    }
    const source=safeLink(weather.sourceUrl,'Weather source ↗');source.className='vaisha-weather-source';card.appendChild(source);
    return card;
  }

  function render() {
    if (!panel || panel.hidden) return;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 90;
    list.replaceChildren();
    if (!turns.length) {
      const welcome = element('div', 'vaisha-welcome');
      const welcomeMark = element('span', 'vaisha-welcome-mark');
      welcomeMark.setAttribute('aria-hidden', 'true');
      welcomeMark.innerHTML = '<svg viewBox="0 0 40 40" aria-hidden="true"><path d="M29 7H11a6 6 0 0 0-6 6v12a6 6 0 0 0 6 6h3v5l7-5h8a6 6 0 0 0 6-6V13a6 6 0 0 0-6-6Z" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M22 11c1.3 4.8 3.2 6.7 8 8-4.8 1.3-6.7 3.2-8 8-1.3-4.8-3.2-6.7-8-8 4.8-1.3 6.7-3.2 8-8Z" fill="currentColor"/></svg>';
      welcome.append(welcomeMark, element('h2', '', 'A little help, from Nexa.'),
        element('p', '', 'Questions, words, ideas—where shall we start?'));
      const starters = element('div', 'vaisha-starters');
      for (const prompt of ['Write a birthday wish', 'Help me reply to a message', 'Plan an event', 'Translate a message', 'Suggest a film to watch', 'Tell me a story']) {
        const button = element('button', 'vaisha-starter', prompt);
        button.type = 'button'; button.dataset.action = 'starter'; button.dataset.prompt = prompt;
        button.disabled = !configured;
        starters.appendChild(button);
      }
      welcome.appendChild(starters);
      list.appendChild(welcome);
    }
    for (const turn of turns) {
      const user = element('article', 'vaisha-message vaisha-user', turn.user);
      user.setAttribute('aria-label', 'You');
      for (const file of turn.attachments || []) user.appendChild(element('small','vaisha-sent-file',`📎 ${file.name} · original not retained`));
      if(turn.user||turn.attachments?.length)list.appendChild(user);
      const reply = element('article', 'vaisha-message vaisha-assistant');
      if(turn.mode&& !turn.assistant)continue;
      const replyName=turn.companion||'Nexa';
      reply.setAttribute('aria-label',replyName);
      reply.appendChild(element('span','vaisha-reply-label',replyName+(turn.mode==='voice'?' · Voice':turn.mode==='video'?' · Video':'')));
      if(turn.weather) reply.appendChild(renderWeatherCard(turn.weather));
      reply.appendChild(renderRichText(turn.assistant || (turn.state === 'pending' ? 'Thinking…' : 'No reply received.'), turn.citations || []));
      if (turn.citations?.length) {
        const sources = element('details', 'vaisha-sources');
        sources.appendChild(element('summary', '', 'Sources'));
        const links = element('ol');
        const seen = new Set();
        for (const citation of turn.citations) {
          if (seen.has(citation.url)) continue;
          seen.add(citation.url);
          const item = element('li'), link = safeLink(citation.url, citation.title || citation.url);
          if (link) { item.appendChild(link); links.appendChild(item); }
        }
        sources.appendChild(links); reply.appendChild(sources);
      }
      if (turn.state === 'stopped') reply.appendChild(element('small', 'vaisha-turn-note', 'Stopped'));
      if (turn.state === 'error') reply.appendChild(element('small', 'vaisha-turn-note', 'Reply incomplete · send your question again to retry'));
      if (turn.truncated) reply.appendChild(element('small', 'vaisha-turn-note', 'Reply shortened · ask Nexa to continue'));
      list.appendChild(reply);
    }
    list.setAttribute('aria-busy', String(!!controller));
    if (nearBottom || controller) list.scrollTop = list.scrollHeight;
    updateControls();
  }

  function queueRender() {
    if (paintQueued) return;
    paintQueued = true;
    requestAnimationFrame(() => { paintQueued = false; render(); });
  }

  // Send only complete turns typed in Nexa. Bound by pairs, so truncation
  // cannot leave an assistant answer without the question that preceded it.
  function contextFor(text) {
    const pairs = turns.filter(turn => turn.state === 'complete' && turn.user && turn.assistant).slice(-9);
    const question = turn => (turn.user + (turn.attachments?.length ? ` [Previously attached file: ${turn.attachments[0].name}. Original not retained; ask to reattach for further inspection.]` : '')).slice(0,4000);
    while (pairs.length && pairs.reduce((sum, turn) => sum + question(turn).length + turn.assistant.length, text.length) > 24000) pairs.shift();
    return [...pairs.flatMap(turn => [{ role:'user', content:question(turn) }, { role:'assistant', content:turn.assistant }]),
      { role:'user', content:text }];
  }

  function cancelReply() {
    generation++;
    controller?.abort(); controller = null;
    const last = turns[turns.length - 1];
    if (last?.state === 'pending') last.state = 'stopped';
    if (statusLine && configured) statusLine.textContent = 'Ready';
    if (panel) updateControls();
    persistHistory();
  }

  async function submit() {
    if (!usable() || controller || !configured || readingAttachment || dictationActive || voiceStartPending || liveTextPending) return;
    const attachment = pendingAttachment;
    const text = input.value.trim() || (attachment ? (attachment.mime === 'application/pdf' ? 'Summarise this PDF.' : 'Describe this image.') : '');
    if (!text || text.length > MAX_USER_CHARS) return;
    if(voiceActive){
      if(attachment){showError('Send attachments outside a live call.');return;}
      const callbacks=liveTranscript,epoch=voiceMemoryEpoch,accountOwner=owner;liveTextPending=true;updateControls();
      try{const service=videoActive?window.VaultlixNexaVideo:window.VaultlixVaishaVoice;
        if(!await service?.sendText(text))throw Error('Wait until the call connects, then send again.');
        if(!usable()||owner!==accountOwner||epoch!==voiceMemoryEpoch)return;
        callbacks?.onTranscript({role:'user',message:text});input.value='';input.style.height='auto';errorBox.hidden=true;scrollToLatest();
      }catch(error){if(usable())showError(error.message||'Message could not be sent.');}
      finally{liveTextPending=false;if(usable())updateControls();}return;
    }
    const account = identity(), messages = contextFor(text),memory=voiceMemory,epoch=voiceMemoryEpoch;
    const selectedVoice=panel.querySelector('#vaisha-voice-select').value||'meera';
    const turn = { user:text, assistant:'', citations:[], attachments:attachment ? [{name:attachment.name,mime:attachment.mime}] : [], companion:selectedVoice==='nilan'?'Nilan':'Mira', state:'pending' };
    clearAttachment();
    turns.push(turn);
    // Bound in-memory history as well as the upstream context.
    if (turns.length > 30) turns.splice(0, turns.length - 30);
    input.value = ''; input.style.height = 'auto'; errorBox.hidden = true;
    const requestGeneration = ++generation;
    const requestController = controller = new AbortController();
    const timeout = setTimeout(() => requestController.abort(), 70000);
    statusLine.textContent = 'Nexa is replying…';
    render(); list.scrollTop = list.scrollHeight;
    persistHistory();
    let reader;
    try {
      const response = await fetch('/api/vaisha/chat', {
        method:'POST', cache:'no-store', credentials:'same-origin', signal:requestController.signal,
        headers:{ 'Content-Type':'application/json','X-Vaultlix-Account':account.accountId,'X-Vaultlix-Session':account.sessionToken },
        body:JSON.stringify({ accountId:account.accountId, sessionToken:account.sessionToken, messages, companion:selectedVoice,memory:memory?.context()||'', ...(attachment ? {attachment:{name:attachment.name,data:attachment.data}} : {}) }),
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        throw new Error(typeof failure.error === 'string' ? failure.error : 'Nexa could not respond. Try again later.');
      }
      if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body?.getReader) throw new Error('Nexa returned an unreadable reply.');
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '', finished = false;
      for (;;) {
        const chunk = await reader.read();
        if (requestGeneration !== generation || !usable()) return;
        buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream:true });
        if (buffer.length > 128 * 1024) throw new Error('Nexa’s reply was too large.');
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const event = JSON.parse(data);
          if (event.type === 'delta' && typeof event.text === 'string') {
            if (turn.assistant.length + event.text.length > 16000) throw new Error('Nexa’s reply was too large.');
            turn.assistant += event.text; queueRender();
          } else if (event.type === 'citation' && turn.citations.length < 40) {
            const c = event.citation;
            if (c && safeLink(c.url, c.title) && Number.isInteger(c.start) && Number.isInteger(c.end)
                && c.start >= 0 && c.end > c.start && c.end <= 16000) {
              turn.citations.push({url:c.url,title:String(c.title || '').slice(0,240),start:c.start,end:c.end}); queueRender();
            }
          } else if (event.type === 'weather') {
            turn.weather=normalizeWeatherCard(event.weather);queueRender();
          } else if (event.type === 'status') {
            statusLine.textContent = event.status === 'searching' ? 'Searching the web…' : 'Nexa is replying…';
          } else if (event.type === 'error') throw new Error(event.error || 'Nexa’s reply was interrupted.');
          else if (event.type === 'done') { finished = true; turn.truncated = !!event.truncated; }
        }
        if (finished || chunk.done) break;
      }
      if (!finished || !turn.assistant) throw new Error('Nexa’s reply was interrupted. Send your question again.');
      turn.state = 'complete';
      if(memory===voiceMemory&&epoch===voiceMemoryEpoch){memory?.record({role:'user',message:text});memory?.record({role:'agent',message:turn.assistant});}
      statusLine.textContent = 'Ready';
    } catch (error) {
      if (requestGeneration !== generation) return;
      turn.state = 'error';
      statusLine.textContent = 'Ready to try again';
      errorBox.textContent = error.name === 'AbortError' ? 'Nexa took too long. Send your question again.' : error.message;
      errorBox.hidden = false;
    } finally {
      clearTimeout(timeout);
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
      if (requestGeneration === generation) { controller = null; persistHistory(); render(); }
    }
  }

  function normalizeHistory(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(-30).filter(turn => turn && typeof turn.user === 'string' && turn.user.length <= 4000
      && typeof turn.assistant === 'string' && turn.assistant.length <= 16000).map(turn => ({
      user:turn.user, assistant:turn.assistant, ...(turn.mode==='voice'||turn.mode==='video'?{mode:turn.mode}:{}),...(turn.companion==='Mira'||turn.companion==='Nilan'?{companion:turn.companion}:{}),weather:normalizeWeatherCard(turn.weather),
      attachments:(Array.isArray(turn.attachments) ? turn.attachments : []).slice(0,1).filter(file=>file && typeof file.name==='string').map(file=>({name:file.name.slice(0,180),mime:file.mime==='application/pdf'?'application/pdf':'image/jpeg'})),
      state:['complete','stopped','error'].includes(turn.state) ? turn.state : 'stopped',
      truncated:!!turn.truncated,
      citations:(Array.isArray(turn.citations) ? turn.citations : []).slice(0,40).filter(c => c && safeLink(c.url,c.title)
        && Number.isInteger(c.start) && Number.isInteger(c.end) && c.start >= 0 && c.end > c.start && c.end <= turn.assistant.length)
        .map(c => ({url:c.url,title:String(c.title || '').slice(0,240),start:c.start,end:c.end})),
    }));
  }

  function persistHistory() {
    if (!owner || !historyLoaded || !bridge?.saveHistory) return;
    // Snapshot before asynchronous encryption; a later New chat invalidates it.
    const snapshot = normalizeHistory(turns);
    Promise.resolve(bridge.saveHistory(snapshot)).catch(() => {});
  }

  async function open(options) {
    const account = options.getAccount?.();
    if (!account || options.isLocked()) return;
    if (owner !== account.accountId) reset();
    bridge = options; owner = account.accountId;
    setup();clearVoiceInvite();
    panel.hidden = false; panel._updateViewport();
    panel._background = document.querySelector('.screen.active');
    if (panel._background) panel._background.inert = true;
    document.body.classList.add('vaisha-open');
    errorBox.hidden = true; setInfoOpen(false);
    configured = false; statusLine.textContent = 'Connecting to Nexa…'; render();void checkVideoAccess();
    panel.querySelector('[data-action="close"]').focus({ preventScroll:true });
    statusController?.abort();
    const request = statusController = new AbortController();
    const timer = setTimeout(() => request.abort(), 10000);
    try {
      await ensureConversationTools();await ensureVoiceMemory();if(!usable()||statusController!==request)return;void voiceMemory?.compressLatest();
      if (!historyLoaded) {
        const saved = await bridge.loadHistory?.();
        if (!usable() || statusController !== request) return;
        turns = normalizeHistory(saved); historyLoaded = true;
        render(); scrollToLatest();
      }
      const response = await fetch('/api/vaisha/status', {
        method:'POST', cache:'no-store', credentials:'same-origin', signal:request.signal,
        headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify({ accountId:account.accountId, sessionToken:account.sessionToken }),
      });
      const data = await response.json();
      if (!usable() || statusController !== request) return;
      if (!response.ok) throw new Error(data.error || 'Sign in again to use Nexa.');
      configured = data.configured === true;
      statusLine.textContent = configured ? `Up to ${Number(data.dailyLimit) || 50} requests per 24 hours` : 'Nexa is temporarily unavailable. Please try again later.';
    } catch (error) {
      if (usable() && statusController === request) statusLine.textContent = error.name === 'AbortError' ? 'Nexa could not connect. Close and reopen to retry.' : 'Nexa is unavailable. Check your connection or sign in again.';
    } finally { clearTimeout(timer); if (usable()) render(); }
  }

  function close() {
    clearVoiceInvite();
    window.VaultlixVaishaDictation?.cancel(); window.VaultlixNexaVideo?.end(); window.VaultlixVaishaVoice?.end(); clearAttachment();
    cancelReply(); statusController?.abort(); statusController = null;
    if (panel) { input.value = ''; input.blur(); panel.hidden = true; }
    if (panel?._background) { panel._background.inert = false; panel._background = null; }
    document.body.classList.remove('vaisha-open');
    document.getElementById('vaisha-launch')?.focus({ preventScroll:true });
  }

  function reset({ preserveHistory = false } = {}) {
    voiceMemoryEpoch++;liveTranscript=null;close();
    voiceMemory?.dispose();voiceMemory=null;
    if (!preserveHistory) bridge?.clearHistory?.();
    turns = []; owner = null; configured = false; historyLoaded = false; bridge = null;
    if (list) list.replaceChildren();
    if (errorBox) { errorBox.textContent = ''; errorBox.hidden = true; }
  }

  window.VaultlixVaisha = { open, close, reset };
})();
