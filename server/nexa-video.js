'use strict';
// A restricted, opt-in preview. Provider credentials and signed voice URLs stay server-side.
function createNexaVideo({runwayKey,avatarId,agentId,elevenKey,miraVoiceId,authenticate,authorize,eligible,rateLimited,fetchImpl=fetch,now=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms))}) {
  const sessions=new Map();
  const configured=()=>!!(runwayKey&&avatarId&&agentId&&elevenKey&&miraVoiceId);
  const available=async accountId=>configured()&&eligible(accountId)&&await authorize(accountId);
  async function runway(route,method='GET',body){
    const r=await fetchImpl('https://api.dev.runwayml.com/v1/'+route,{method,headers:{Authorization:'Bearer '+runwayKey,'X-Runway-Version':'2024-11-06','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000)});
    if(method==='DELETE'&&r.status===404)return {};
    if(!r.ok)throw Error('Video provider request failed');
    return r.status===204?{}:r.json();
  }
  async function stop(s){
    s.cancelled=true;clearTimeout(s.timer);
    // Keep failed deletions leased for retry, rather than forgetting a paid session.
    if(s.id){try{await runway('realtime_sessions/'+s.id,'DELETE');s.id=null;}catch{schedule(s,10000);return;}}
    if(sessions.get(s.accountId)===s)sessions.delete(s.accountId);
  }
  function schedule(s,delay){clearTimeout(s.timer);s.timer=setTimeout(()=>void stop(s),delay);s.timer.unref?.();}
  function reply(res,status,body){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));}
  async function handle({path,method,data,res}){
    if(method!=='POST')return reply(res,405,{error:'Use POST.'});
    const accountId=data?.accountId;
    if(!/^[a-f0-9]{64}$/.test(accountId||'')||!authenticate(accountId,data.sessionToken))return reply(res,401,{error:'Sign in again to use Nexa.'});
    try{
      if(path==='/api/vaisha/video/access')return reply(res,200,{allowed:await available(accountId)});
      const previewId=data?.previewId;
      if(!/^[a-f0-9-]{36}$/.test(previewId||''))return reply(res,400,{error:'Start a new video preview.'});
      const current=sessions.get(accountId);
      if(path==='/api/vaisha/video/end'){
        if(current?.previewId===previewId)await stop(current);
        return reply(res,200,{ok:true});
      }
      if(!await available(accountId)){
        if(current)await stop(current);
        return reply(res,403,{error:'This video preview is not enabled for your account.'});
      }
      if(path==='/api/vaisha/video/heartbeat'){
        if(!current||current.previewId!==previewId||current.cancelled)return reply(res,410,{error:'Video preview ended.'});
        schedule(current,45000);return reply(res,200,{ok:true});
      }
      if(path!=='/api/vaisha/video/start')return reply(res,404,{error:'Not found.'});
      if(current)return reply(res,409,{error:'End your current video preview first.'});
      if(await rateLimited('nexa-video:'+accountId,6,3600000))return reply(res,429,{error:'Please wait before trying another video connection.'});
      const s={accountId,previewId,cancelled:false,id:null};sessions.set(accountId,s);schedule(s,120000);
      const gone=()=>s.cancelled||res.destroyed;
      try{
        const headers={'xi-api-key':elevenKey};
        const r=await fetchImpl('https://api.elevenlabs.io/v1/convai/agents/'+agentId,{headers,signal:AbortSignal.timeout(15000)});
        if(!r.ok)throw Error('Voice verification failed');const a=await r.json();
        if(a.conversation_config?.tts?.voice_id!==miraVoiceId||a.conversation_config?.tts?.agent_output_audio_format!=='pcm_16000'||a.conversation_config?.asr?.user_input_audio_format!=='pcm_16000'||a.platform_settings?.auth?.enable_auth!==true)throw Error('Mira voice configuration changed');
        if(gone())return;
        const signedResponse=await fetchImpl('https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id='+encodeURIComponent(agentId),{headers,signal:AbortSignal.timeout(15000)});
        if(!signedResponse.ok)throw Error('Voice authorization failed');const signed=await signedResponse.json();
        if(gone())return;
        const created=await runway('realtime_sessions','POST',{model:'gwm1_avatars',avatar:{type:'custom',avatarId},maxDuration:1800,integration:{type:'elevenlabs',signedUrl:signed.signed_url}});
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
      }catch{if(!res.destroyed)reply(res,502,{error:'Mira video could not connect. Please try again.'});}
      finally{if(!s.delivered)await stop(s);}
    }catch{return reply(res,503,{error:'Video preview is temporarily unavailable.'});}
  }
  return {handle,available,close:()=>Promise.all([...sessions.values()].map(stop))};
}
function createPreviewEligibility({numbers='',legacyNumber='',findAccount}){
  const allowed=[...new Set((numbers+','+legacyNumber).split(/[\s,]+/).filter(number=>/^[2-9][0-9]{5,9}$/.test(number)))];
  return accountId=>!!accountId&&allowed.some(number=>findAccount(number)?.accountId===accountId);
}
module.exports={createNexaVideo,createPreviewEligibility};
