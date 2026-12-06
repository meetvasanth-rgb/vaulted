'use strict';
const MAX_AUDIO_BYTES=5*1024*1024;
function audioInput(data) {
  if(typeof data?.audio!=='string'||data.audio.length>Math.ceil(MAX_AUDIO_BYTES/3)*4+80||!Number.isFinite(data.durationMs)||data.durationMs<500||data.durationMs>65000) return null;
  const m=/^data:(audio\/(?:webm|mp4|ogg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(data.audio);
  if(!m||m[2].length%4)return null;
  const bytes=Buffer.from(m[2],'base64');
  if(!bytes.length||bytes.length>MAX_AUDIO_BYTES||bytes.toString('base64')!==m[2])return null;
  const type=m[1];const valid=type==='audio/webm'?bytes.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3])):type==='audio/ogg'?bytes.subarray(0,4).toString()==='OggS':bytes.subarray(4,8).toString()==='ftyp';
  return valid?{bytes,type,extension:type.split('/')[1]}:null;
}
function createVaishaDictationHandler({apiKey,authenticate,rateLimited,model='gpt-transcribe',fetchImpl=fetch}) {
  const active=new Set();
  return async function({method,data,res,ip}) {
    const json=(status,body)=>{if(res.destroyed)return;res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
    if(method!=='POST')return json(405,{error:'Use POST.'});
    if(!data||!/^[a-f0-9]{64}$/.test(data.accountId||'')||!authenticate(data.accountId,data.sessionToken))return json(401,{error:'Sign in to use voice input.'});
    if(!apiKey)return json(503,{error:'Voice input is temporarily unavailable.'});
    const file=audioInput(data);if(!file)return json(400,{error:'Record a new message, up to 60 seconds.'});
    if(active.has(data.accountId)||active.size>=4)return json(429,{error:'Voice input is busy. Please try again shortly.'});
    active.add(data.accountId);const controller=new AbortController();
    const cancel=()=>{if(!res.writableEnded)controller.abort();};res.once('close',cancel);
    const timer=setTimeout(()=>controller.abort(),45000);
    try {
      if(await rateLimited(`vaisha-dictation-minute:${data.accountId}`,10,60000)||await rateLimited(`vaisha-dictation-day:${data.accountId}`,50,86400000)||await rateLimited(`vaisha-dictation-ip:${ip}`,100,3600000))return json(429,{error:'Voice input limit reached. Please try again later.'});
      if(res.destroyed)return;
      const form=new FormData();form.set('file',new Blob([file.bytes],{type:file.type}),`voice.${file.extension}`);form.set('model',model);
      const upstream=await fetchImpl('https://api.openai.com/v1/audio/transcriptions',{method:'POST',headers:{Authorization:`Bearer ${apiKey}`},body:form,signal:controller.signal});
      if(!upstream.ok){await upstream.body?.cancel?.().catch(()=>{});return json(502,{error:'Vaisha could not transcribe that. Please try again.'});}
      const result=await upstream.json();const text=typeof result.text==='string'?result.text.trim():'';
      if(!text)return json(422,{error:'Vaisha did not catch that. Please try again.'});
      if(text.length>4000)return json(422,{error:'Please record a shorter message.'});
      return json(200,{text});
    }catch(_){return json(502,{error:controller.signal.aborted?'Voice input took too long. Please try again.':'Vaisha could not transcribe that. Please try again.'});}
    finally{clearTimeout(timer);res.off('close',cancel);controller.abort();active.delete(data.accountId);}
  };
}
module.exports={createVaishaDictationHandler,audioInput};
