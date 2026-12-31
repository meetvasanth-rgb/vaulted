'use strict';
const {WebSocket,WebSocketServer}=require('ws');
const {memoryContext}=require('./vaisha-voice-memory');
const {createWebToolSession}=require('./nexa-web-search');
const VOICE_SETTINGS=require('./vaisha-voice-settings.json');
const BASE='https://api.elevenlabs.io/v1/convai';
const MAX_BUFFER=512*1024;
const PUBLIC_EVENTS=new Set(['conversation_initiation_metadata','audio','interruption','agent_response','agent_response_correction','user_transcript','agent_response_complete']);
function createElevenLabsVoice({webSearch,apiKey,agentId,miraVoiceId='zfNugfm9luNuqDJU8W7P',nilanVoiceId,nilanAgentId,authenticate,authorize,rateLimited,fetchImpl=fetch,WebSocketImpl=WebSocket,accessCheckIntervalMs=15000,authTimeoutMs=5000,maxConcurrent=4,getClientIp=req=>req.socket.remoteAddress||'unknown'}){
  const wss=new WebSocketServer({noServer:true,maxPayload:64*1024,perMessageDeflate:false});
  const active=new Set();
  const voices=Object.freeze({meera:miraVoiceId,nilan:nilanVoiceId});
  const configured=()=>!!apiKey&&/^[A-Za-z0-9_-]{1,100}$/.test(agentId||'');
  function upgrade(req,socket,head){
    // Browsers must originate from the same app. No bearer tokens in URLs.
    if(req.headers.origin){try{if(new URL(req.headers.origin).host!==req.headers.host){socket.destroy();return;}}catch(_){socket.destroy();return;}}
    if(wss.clients.size>=32){socket.destroy();return;}
    wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws,req));
  }
  wss.on('connection',(client,req)=>{
    let webTools=null,upstream=null,phase='auth',accountId,sessionToken,ended=false,guardBusy=false;
    let burstAt=Date.now(),burst=0,ready=false;
    const ip=getClientIp(req);
    const controller=new AbortController();
    const authTimer=setTimeout(()=>stop('Voice sign-in timed out.'),authTimeoutMs);authTimer.unref?.();
    const connectTimer=setTimeout(()=>stop('Voice could not connect. Please try again.'),40000);connectTimer.unref?.();
    const guard=setInterval(async()=>{
      if(!accountId||ended||guardBusy)return;guardBusy=true;
      try{if(!authenticate(accountId,sessionToken)||!await authorize(accountId))stop('Voice access was revoked.');}
      catch(_){stop('Voice access is temporarily unavailable.');}
      finally{guardBusy=false;}
    },accessCheckIntervalMs);guard.unref?.();
    function stop(reason='Voice ended.'){
      if(ended)return;ended=true;phase='ended';active.delete(client);sessionToken=null;
      clearTimeout(authTimer);clearTimeout(connectTimer);clearInterval(guard);controller.abort();webTools?.close();
      if(upstream){upstream.removeAllListeners('message');upstream.terminate();}
      if(client.readyState===WebSocket.OPEN)client.close(4000,reason);
      // Bound graceful-close waits even when the other endpoint is unresponsive.
      const timer=setTimeout(()=>client.terminate(),1000);timer.unref?.();
    }
    client.on('close',()=>stop());client.on('error',()=>stop('Voice disconnected.'));
    client.on('message',async(raw,isBinary)=>{
      if(ended)return;
      if(isBinary)return stop('Voice connection could not be prepared.');
      let message;try{message=JSON.parse(raw.toString());}catch(_){return stop('Voice connection could not be prepared.');}
      if(phase==='auth'){
        phase='authorizing';clearTimeout(authTimer);
        const auth=message?.type==='conversation_initiation_client_data'?message.dynamic_variables:null;
        accountId=auth?.vaultlix_account;sessionToken=auth?.vaultlix_session;
        try{
          if(!/^[a-f0-9]{64}$/.test(accountId||'')||typeof sessionToken!=='string'||!authenticate(accountId,sessionToken))return stop('Sign in to use Nexa voice.');
          if(!await authorize(accountId))return stop('A one-time invitation code is required for Nexa voice.');
          if(ended)return;
          const choice=auth?.vaultlix_voice??'meera';
          if(typeof choice!=='string'||!Object.hasOwn(voices,choice)||!voices[choice])return stop('Choose an available Nexa voice.');
          let remembered;try{remembered=memoryContext(auth?.vaultlix_memory);}catch(_){return stop('Voice memory could not be read. Clear voice memory and try again.');}
          const voiceId=voices[choice];
          const selectedAgentId=choice==='nilan'?nilanAgentId:agentId;
          if(!/^[A-Za-z0-9_-]{1,100}$/.test(selectedAgentId||''))return stop('This Nexa voice is temporarily unavailable.');
          if(!configured())return stop('Nexa voice is temporarily unavailable.');
          if(active.size>=maxConcurrent||[...active].some(ws=>ws.voiceOwner===accountId))return stop('A voice session is already running. Try again later.');
          client.voiceOwner=accountId;active.add(client);
          if(await rateLimited(`vaisha-voice-ip:${ip}`,20,3600000))return stop('Voice limit reached. Please try again later.');
          if(ended)return;
          const headers={'xi-api-key':apiKey};
          const configResponse=await fetchImpl(`${BASE}/agents/${encodeURIComponent(selectedAgentId)}`,{headers,signal:controller.signal});
          if(!configResponse.ok)return stop('Nexa voice setup is unavailable.');
          const config=await configResponse.json();
          // A public agent would bypass Vaultlix's invitation checks. Fail closed.
          const settings=config.platform_settings,conversation=config.conversation_config;
          const prompt=conversation?.agent?.prompt;
          // Both voices use the same managed Claude model; no external-LLM fallback.
          const claude=prompt?.llm==='claude-sonnet-5-5'&&!prompt.custom_llm;
          // Fail closed if either voice drifts from the settings approved in the audition.
          const expressive=Object.entries(VOICE_SETTINGS).every(([key,value])=>conversation?.tts?.[key]===value);
          if(settings?.auth?.enable_auth!==true||settings?.privacy?.record_voice!==false||settings?.privacy?.retention_days!==0||!claude||!expressive)return stop('Nexa voice setup needs attention.');
          const response=await fetchImpl(`${BASE}/conversation/get-signed-url?agent_id=${encodeURIComponent(selectedAgentId)}&include_conversation_id=true`,{headers,signal:controller.signal});
          if(!response.ok)return stop('Nexa voice could not connect. Please try again.');
          const data=await response.json();const url=new URL(data.signed_url);
          if(url.protocol!=='wss:'||url.hostname!=='api.elevenlabs.io'||url.pathname!=='/v1/convai/conversation')return stop('Nexa voice could not connect.');
          if(ended||!authenticate(accountId,sessionToken)||!await authorize(accountId))return stop('Voice access was revoked.');
          if(ended)return;
          upstream=new WebSocketImpl(url.href,{maxPayload:256*1024,perMessageDeflate:false,handshakeTimeout:10000});
          webTools=createWebToolSession({search:webSearch,accountId,valid:async()=>!ended&&!!authenticate(accountId,sessionToken)&&await authorize(accountId),send:event=>{if(!ended&&upstream.readyState===WebSocket.OPEN&&upstream.bufferedAmount<MAX_BUFFER)upstream.send(JSON.stringify(event));}});
          phase='connecting';
          upstream.on('error',()=>stop('Nexa voice was interrupted. Please try again.'));
          upstream.on('close',code=>stop(code===1000?'Voice ended.':'Nexa could not generate a reply. Please try again.'));
          upstream.on('open',()=>{
            if(ended)return upstream.terminate();
            // Only the server-selected voice override is sent; client overrides and credentials stay local.
            upstream.send(JSON.stringify({type:'conversation_initiation_client_data',dynamic_variables:{nexa_memory_context:remembered},conversation_config_override:{tts:{voice_id:voiceId}}}));
          });
          upstream.on('message',data=>{
            if(ended)return;
            let event;try{event=JSON.parse(data.toString());}catch(_){return stop('Nexa voice was interrupted.');}
            if(event.type==='ping'){if(upstream.readyState===WebSocket.OPEN)upstream.send(JSON.stringify({type:'pong',event_id:event.ping_event?.event_id}));return;}
            if(webTools.handle(event))return;
            event=webTools.decorate(event);
            if(event.type==='client_error')return stop('Nexa voice was interrupted. Please try again.');
            if(!PUBLIC_EVENTS.has(event.type))return;
            if(event.type==='conversation_initiation_metadata'){ready=true;phase='streaming';clearTimeout(connectTimer);}
            if(!ready)return;
            if(client.bufferedAmount>MAX_BUFFER)return stop('Voice connection is too slow. Please try again.');
            if(client.readyState===WebSocket.OPEN)client.send(JSON.stringify(event));
          });
        }catch(_){stop('Nexa voice could not connect. Please try again later.');}
        return;
      }
      if(phase!=='streaming')return stop('Voice connection could not be prepared.');
      if(Date.now()-burstAt>1000){burstAt=Date.now();burst=0;}
      if(++burst>100)return stop('Voice connection limit reached.');
      if(upstream?.bufferedAmount>MAX_BUFFER)return stop('Voice connection is too slow. Please try again.');
      if(upstream?.readyState!==WebSocket.OPEN)return;
      if(typeof message.user_audio_chunk==='string'&&message.user_audio_chunk.length<=48000&&/^[A-Za-z0-9+/]*={0,2}$/.test(message.user_audio_chunk))upstream.send(JSON.stringify({user_audio_chunk:message.user_audio_chunk}));
      else if(message.type==='user_message'&&typeof message.text==='string'&&message.text.trim()&&message.text.length<=4000){
        try{
          if(await rateLimited(`nexa-voice-text:${accountId}`,30,60000))return stop('Please wait before sending another message.');
          if(ended||upstream?.readyState!==WebSocket.OPEN)return;
          if(!authenticate(accountId,sessionToken)||!await authorize(accountId))return stop('Voice access was revoked.');
          if(!ended&&upstream?.readyState===WebSocket.OPEN)upstream.send(JSON.stringify({type:'user_message',text:message.text.trim()}));
        }catch{return stop('Voice access is temporarily unavailable.');}
      }
      else if(message.type==='user_activity')upstream.send(JSON.stringify({type:'user_activity'}));
      else if(message.type!=='pong')stop('Voice connection could not be prepared.');
    });
  });
  // Old OpenAI voice clients fail closed; no unrestricted fallback.
  async function handle({res,data}){const signedIn=/^[a-f0-9]{64}$/.test(data?.accountId||'')&&authenticate(data.accountId,data.sessionToken);res.writeHead(signedIn?426:401,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({error:signedIn?'Reopen Vaultlix to update live voice.':'Sign in to use Nexa voice.'}));}
  handle.upgrade=upgrade;handle.configured=configured;
  handle.close=()=>{for(const client of wss.clients)client.terminate();wss.close();};
  return handle;
}
module.exports={createElevenLabsVoice};
