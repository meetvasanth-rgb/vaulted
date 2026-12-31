'use strict';
const {memoryContext}=require('./vaisha-voice-memory');
const {createVideoMemoryRelay}=require('./nexa-video-memory-relay');
// A restricted, opt-in preview. Provider credentials and signed voice URLs stay server-side.
function createNexaVideo({webSearch,runwayKey,avatarId,agentId,elevenKey,miraVoiceId,nilanAvatarId,nilanAgentId,nilanVoiceId,relayOrigin,authenticate,authorize,eligible,rateLimited,onDiagnostic=()=>{},memoryRelayFactory=createVideoMemoryRelay,fetchImpl=fetch,now=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms))}) {
  const sessions=new Map();
  const memoryRelay=relayOrigin?memoryRelayFactory({origin:relayOrigin,webSearch}):null;
  const transcript=(s,data)=>({events:s?.bridge?.eventsSince(data?.transcriptCursor)||[]});
  const profiles={meera:{avatarId,agentId,voiceId:miraVoiceId},nilan:{avatarId:nilanAvatarId,agentId:nilanAgentId,voiceId:nilanVoiceId}};
  const configured=voice=>{const p=profiles[voice];return !!(runwayKey&&elevenKey&&p?.avatarId&&p.agentId&&p.voiceId);};
  const available=async (accountId,voice='meera')=>configured(voice)&&eligible(accountId)&&await authorize(accountId);
  async function runway(route,method='GET',body){
    const r=await fetchImpl('https://api.dev.runwayml.com/v1/'+route,{method,headers:{Authorization:'Bearer '+runwayKey,'X-Runway-Version':'2024-11-06','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(method==='DELETE'?8000:30000)});
    if(method==='DELETE'&&r.status===404)return {};
    if(!r.ok)throw Error('Video provider request failed');
    return r.status===204?{}:r.json();
  }
  async function stop(s){
    s.cancelled=true;clearTimeout(s.timer);s.bridge?.close();
    // Keep failed deletions leased for retry, rather than forgetting a paid session.
    if(s.id){try{await runway('realtime_sessions/'+s.id,'DELETE');s.id=null;}catch{schedule(s,10000);return;}}
    if(sessions.get(s.accountId)===s)sessions.delete(s.accountId);
  }
  function schedule(s,delay){clearTimeout(s.timer);s.timer=setTimeout(()=>void stop(s),delay);s.timer.unref?.();}
  function reply(res,status,body){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));}
  async function handle({path,method,data,res,ip}){
    if(method!=='POST')return reply(res,405,{error:'Use POST.'});
    const accountId=data?.accountId;
    if(!/^[a-f0-9]{64}$/.test(accountId||'')||!authenticate(accountId,data.sessionToken))return reply(res,401,{error:'Sign in again to use Nexa.'});
    try{
      if(path==='/api/vaisha/video/access'){const allowed=await available(accountId);return reply(res,200,{allowed,voices:allowed?Object.keys(profiles).filter(configured):[]});}
      const previewId=data?.previewId;
      if(!/^[a-f0-9-]{36}$/.test(previewId||''))return reply(res,400,{error:'Start a new video preview.'});
      const current=sessions.get(accountId);
      if(path==='/api/vaisha/video/end'){
        if(current?.previewId===previewId)await stop(current);
        return reply(res,200,{ok:true,...(memoryRelay?transcript(current?.previewId===previewId?current:null,data):{})});
      }
      if(!await available(accountId)){
        if(current)await stop(current);
        return reply(res,403,{error:'This video preview is not enabled for your account.'});
      }
      if(path==='/api/vaisha/video/message'){
        if(!current||current.previewId!==previewId||current.cancelled)return reply(res,410,{error:'Video conversation ended.'});
        if(typeof data.text!=='string'||!data.text.trim()||data.text.length>4000)return reply(res,400,{error:'Send a shorter message.'});
        if(await rateLimited('nexa-video-text:'+accountId,30,60000))return reply(res,429,{error:'Please wait before sending another message.'});
        if(!authenticate(accountId,data.sessionToken)||!await available(accountId,current.voice))return reply(res,403,{error:'Video access changed.'});
        if(!current.bridge?.sendText(data.text))return reply(res,409,{error:'Wait until the video connects, then send again.'});
        return reply(res,200,{ok:true});
      }
      if(path==='/api/vaisha/video/heartbeat'){
        if(!current||current.previewId!==previewId||current.cancelled)return reply(res,410,{error:'Video preview ended.'});
        if(current.bridge?.isClosed()){const final=transcript(current,data);await stop(current);return reply(res,410,{error:'The video voice connection ended. Start again to continue.',...final});}
        schedule(current,45000);return reply(res,200,{ok:true,...(memoryRelay?transcript(current,data):{})});
      }
      if(path!=='/api/vaisha/video/start')return reply(res,404,{error:'Not found.'});
      const voice=data.voice??'meera';
      if(!['meera','nilan'].includes(voice))return reply(res,400,{error:'Choose Mira or Nilan.'});
      if(!configured(voice))return reply(res,503,{error:'This video voice is temporarily unavailable.'});
      const profile=profiles[voice];
      let remembered;try{remembered=memoryContext(data.memory);}catch{return reply(res,400,{error:'Video memory could not be read. Clear voice memory and try again.'});}
      if(data.memory&&!memoryRelay)return reply(res,503,{error:'Video memory is not configured.'});
      if(current)return reply(res,409,{error:'End your current video preview first.'});
      // Approved preview accounts may reconnect without an hourly quota.
      if(await rateLimited('nexa-video-start-ip:'+String(ip||'unknown'),20,60000)){res.setHeader?.('Retry-After','60');return reply(res,429,{error:'Too many rapid video attempts. Please wait a minute and try again.'});}
      const s={accountId,previewId,voice,cancelled:false,id:null,startedAt:now()};sessions.set(accountId,s);schedule(s,120000);
      const gone=()=>s.cancelled||res.destroyed;
      try{
        const headers={'xi-api-key':elevenKey};
        const r=await fetchImpl('https://api.elevenlabs.io/v1/convai/agents/'+profile.agentId,{headers,signal:AbortSignal.timeout(15000)});
        if(!r.ok)throw Error('Voice verification failed');const a=await r.json();
        if(a.conversation_config?.tts?.voice_id!==profile.voiceId||a.conversation_config?.tts?.agent_output_audio_format!=='pcm_16000'||a.conversation_config?.asr?.user_input_audio_format!=='pcm_16000'||a.platform_settings?.auth?.enable_auth!==true)throw Error('Selected voice configuration changed');
        if(memoryRelay&&(a.platform_settings?.privacy?.record_voice!==false||a.platform_settings?.privacy?.retention_days!==0))throw Error('Video memory privacy configuration changed');
        if(gone())return;
        const signedResponse=await fetchImpl('https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id='+encodeURIComponent(profile.agentId),{headers,signal:AbortSignal.timeout(15000)});
        if(!signedResponse.ok)throw Error('Voice authorization failed');const signed=await signedResponse.json();
        if(gone())return;
        if(memoryRelay)s.bridge=memoryRelay.issue({accountId,signedUrl:signed.signed_url,voiceId:profile.voiceId,memory:remembered,onClose:detail=>{if(detail.reason!=='closed')onDiagnostic({event:'nexa_video_relay_closed',sessionId:s.id,elapsedSeconds:Math.round((now()-s.startedAt)/1000),...detail});},valid:async()=>!s.cancelled&&!!authenticate(accountId,data.sessionToken)&&await available(accountId,voice)});
        const created=await runway('realtime_sessions','POST',{model:'gwm1_avatars',avatar:{type:'custom',avatarId:profile.avatarId},maxDuration:1800,integration:{type:'elevenlabs',signedUrl:s.bridge?.url||signed.signed_url}});
        s.id=created.id;
        const deadline=now()+90000;
        while(!gone()&&now()<deadline){
          const state=await runway('realtime_sessions/'+s.id);
          if(state.status==='READY'){
            if(gone())return;
            if(!await available(accountId)||!authenticate(accountId,data.sessionToken))throw Error('Access changed');
            schedule(s,45000);
            reply(res,200,{sessionId:s.id,sessionKey:state.sessionKey,baseUrl:'https://api.dev.runwayml.com'});s.delivered=true;return;
          }
          if(['FAILED','CANCELLED','COMPLETED'].includes(state.status))throw Error('Video session ended');
          await sleep(1500);
        }
        if(!res.destroyed&&!s.cancelled)throw Error('Video setup timed out');
      }catch{if(!res.destroyed)reply(res,502,{error:'Video could not connect. Please try again.'});}
      finally{if(!s.delivered)await stop(s);}
    }catch{return reply(res,503,{error:'Video preview is temporarily unavailable.'});}
  }
  return {handle,available,upgrade:(req,socket,head)=>memoryRelay?memoryRelay.upgrade(req,socket,head):socket.destroy(),close:async()=>{await Promise.all([...sessions.values()].map(stop));memoryRelay?.close();}};
}
function createPreviewEligibility({numbers='',legacyNumber='',findAccount}){
  const allowed=[...new Set((numbers+','+legacyNumber).split(/[\s,]+/).filter(number=>/^[2-9][0-9]{5,9}$/.test(number)))];
  return accountId=>!!accountId&&allowed.some(number=>findAccount(number)?.accountId===accountId);
}
module.exports={createNexaVideo,createPreviewEligibility};
