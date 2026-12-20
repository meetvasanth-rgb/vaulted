const test=require('node:test'),assert=require('node:assert/strict');
const {createNexaVideo,createPreviewEligibility}=require('./nexa-video');
const id='a'.repeat(64),previewId='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
function fixture(overrides={}){
 const calls=[];let voice='mira',granted=true;
 const service=createNexaVideo({runwayKey:'secret',avatarId:'avatar',agentId:'agent',elevenKey:'eleven-secret',miraVoiceId:'mira',authenticate:(i,t)=>i===id&&t==='token',authorize:async()=>granted,eligible:i=>i===id,rateLimited:async()=>false,sleep:async()=>{},fetchImpl:async(url,opts={})=>{
  calls.push({url,opts});let body={};
  if(url.includes('/agents/'))body={conversation_config:{tts:{voice_id:url.includes('/agents/nilan-agent')&&voice==='mira'?'nilan':voice,agent_output_audio_format:'pcm_16000'},asr:{user_input_audio_format:'pcm_16000'}},platform_settings:{auth:{enable_auth:true},privacy:{record_voice:false,retention_days:0}}};
  else if(url.includes('get-signed-url'))body={signed_url:'wss://api.elevenlabs.io/v1/convai/conversation?authorization=provider-only'};
  else if(opts.method==='POST')body={id:'provider-session'};
  else if(opts.method!=='DELETE')body={status:'READY',sessionKey:'short-lived-key'};
  return {ok:true,status:opts.method==='DELETE'?204:200,json:async()=>body};
 },...overrides});
 async function request(action,data={}){const res={status:0,body:null,writeHead(status){this.status=status;},end(body){this.body=JSON.parse(body);}};await service.handle({path:'/api/vaisha/video/'+action,method:'POST',data:{accountId:id,sessionToken:'token',previewId,...data},res});return res;}
 return {service,calls,request,setVoice:v=>voice=v,revoke:()=>granted=false};
}
test('video requires an authenticated eligible account with a live voice grant',async()=>{
 for(const overrides of [{authenticate:()=>false},{eligible:()=>false},{authorize:async()=>false},{runwayKey:''}]){
  const h=fixture(overrides);const r=await h.request('start');assert.ok([401,403].includes(r.status));assert.equal(h.calls.length,0);
 }
});
test('access is checked without creating a paid session; changed identity data cannot bypass it',async()=>{
 const h=fixture();assert.deepEqual((await h.request('access')).body,{allowed:true,voices:['meera']});assert.equal((await h.request('start',{accountId:'b'.repeat(64)})).status,401);assert.equal(h.calls.length,0);
});
test('only the verified Mira bridge is used; keys and signed URL never reach the browser',async()=>{
 const h=fixture();const r=await h.request('start');assert.equal(r.status,200);assert.deepEqual(r.body,{sessionId:'provider-session',sessionKey:'short-lived-key',baseUrl:'https://api.dev.runwayml.com'});
 const create=h.calls.find(c=>c.opts.method==='POST');const body=JSON.parse(create.opts.body);assert.equal(body.integration.type,'elevenlabs');assert.equal(body.integration.signedUrl,'wss://api.elevenlabs.io/v1/convai/conversation?authorization=provider-only');assert.equal(body.maxDuration,1800);assert.equal(body.voice,undefined);
 assert.equal((await h.request('start')).status,409);await h.request('end');assert.equal(h.calls.at(-1).opts.method,'DELETE');await h.service.close();
});
test('Mira voice mismatch fails closed before any video session is created',async()=>{
 const h=fixture();h.setVoice('another-voice');assert.equal((await h.request('start')).status,502);assert.equal(h.calls.some(c=>c.opts.method==='POST'),false);await h.service.close();
});
test('revoked access closes an active session; stale End cannot terminate a newer preview',async()=>{
 const h=fixture();await h.request('start');await h.request('end',{previewId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'});assert.equal(h.calls.some(c=>c.opts.method==='DELETE'),false);
 h.revoke();assert.equal((await h.request('heartbeat')).status,403);assert.equal(h.calls.at(-1).opts.method,'DELETE');await h.service.close();
});
test('End during provider creation deletes the late-created paid session',async()=>{
 let release,started;const ready=new Promise(r=>started=r);const h=fixture({fetchImpl:async(url,opts={})=>{
  if(url.includes('/agents/'))return {ok:true,json:async()=>({conversation_config:{tts:{voice_id:'mira',agent_output_audio_format:'pcm_16000'},asr:{user_input_audio_format:'pcm_16000'}},platform_settings:{auth:{enable_auth:true},privacy:{record_voice:false,retention_days:0}}})};
  if(url.includes('get-signed-url'))return {ok:true,json:async()=>({signed_url:'wss://private'})};
  if(opts.method==='POST'){started();await new Promise(r=>release=r);return {ok:true,json:async()=>({id:'late'})};}
  assert.equal(opts.method,'DELETE');assert.ok(url.endsWith('/late'));return {ok:true,status:204};
 }});
 const pending=h.request('start');await ready;await h.request('end');release();await pending;assert.equal((await h.request('heartbeat')).status,410);await h.service.close();
});

test('additional preview accounts preserve the original account and exclude everyone else',()=>{
 const accounts={'2480599999':{accountId:'first'},'3375856378':{accountId:'second'},'9999999999':{accountId:'other'}};
 const eligible=createPreviewEligibility({numbers:'3375856378, 2480599999',legacyNumber:'2480599999',findAccount:number=>accounts[number]});
 assert.equal(eligible('first'),true);assert.equal(eligible('second'),true);assert.equal(eligible('other'),false);assert.equal(eligible(undefined),false);
});
test('empty or invalid preview settings never grant access; account lookups remain current',()=>{
 let found;const empty=createPreviewEligibility({numbers:'*, invalid, 123',findAccount:()=>({accountId:'anyone'})});assert.equal(empty('anyone'),false);
 const eligible=createPreviewEligibility({legacyNumber:'3375856378',findAccount:()=>found});assert.equal(eligible('new'),false);found={accountId:'new'};assert.equal(eligible('new'),true);
});

test('Nilan uses his own verified voice agent and portrait, with no change to Mira routing',async()=>{
 const h=fixture({nilanAgentId:'nilan-agent',nilanAvatarId:'nilan-avatar',nilanVoiceId:'nilan'});
 assert.deepEqual((await h.request('access')).body,{allowed:true,voices:['meera','nilan']});
 const r=await h.request('start',{voice:'nilan'});assert.equal(r.status,200);
 assert.ok(h.calls[0].url.endsWith('/agents/nilan-agent'));assert.ok(h.calls[1].url.endsWith('agent_id=nilan-agent'));
 const body=JSON.parse(h.calls.find(c=>c.opts.method==='POST').opts.body);assert.equal(body.avatar.avatarId,'nilan-avatar');assert.equal(body.integration.type,'elevenlabs');
 await h.request('end');h.calls.length=0;assert.equal((await h.request('start',{voice:'meera'})).status,200);assert.ok(h.calls[0].url.endsWith('/agents/agent'));await h.service.close();
});
test('unknown or unconfigured video choices never fall back to a different voice',async()=>{
 const h=fixture();for(const voice of ['other','__proto__',{},'nilan']){const r=await h.request('start',{voice});assert.ok([400,503].includes(r.status));}assert.equal(h.calls.length,0);
});
test('Nilan fails closed if his provider voice changes',async()=>{const h=fixture({nilanAgentId:'nilan-agent',nilanAvatarId:'nilan-avatar',nilanVoiceId:'nilan'});h.setVoice('unexpected');assert.equal((await h.request('start',{voice:'nilan'})).status,502);assert.equal(h.calls.some(c=>c.opts.method==='POST'),false);await h.service.close();});

test('ordinary repeat sessions have no shared hourly quota; only short IP bursts are checked',async()=>{const checks=[];const h=fixture({rateLimited:async(...args)=>{checks.push(args);return false;}});for(let n=0;n<8;n++){assert.equal((await h.request('start')).status,200);await h.request('end');}assert.equal(checks.length,8);for(const [key,count,window] of checks){assert.equal(key,'nexa-video-start-ip:unknown');assert.equal(count,20);assert.equal(window,60000);}await h.service.close();});
test('rapid automated retries still receive a clear one-minute burst limit',async()=>{const h=fixture({rateLimited:async()=>true});const r=await h.request('start');assert.equal(r.status,429);assert.match(r.body.error,/wait a minute/);assert.equal(h.calls.length,0);});

test('video memory is validated before provider access and only a one-use relay URL reaches Runway',async()=>{
 const h=fixture({relayOrigin:'https://vaultlix.com'});assert.equal((await h.request('start',{memory:'not json'})).status,400);assert.equal(h.calls.length,0);
 const memory=JSON.stringify({preferences:{addressAs:'Ammu'},sessions:[]});const r=await h.request('start',{memory});assert.equal(r.status,200);
 const body=JSON.parse(h.calls.find(c=>c.opts.method==='POST').opts.body);assert.ok(body.integration.signedUrl.startsWith('wss://vaultlix.com/ws/nexa-video-agent?ticket='));assert.equal(body.integration.signedUrl.includes('Ammu'),false);assert.equal(JSON.stringify(r.body).includes('Ammu'),false);assert.deepEqual((await h.request('end')).body,{ok:true,events:[]});await h.service.close();
});

test('video memory is never sent to an agent that enables recording or retention',async()=>{let calls=0;const h=fixture({relayOrigin:'https://vaultlix.com',fetchImpl:async()=>{calls++;return {ok:true,json:async()=>({conversation_config:{tts:{voice_id:'mira',agent_output_audio_format:'pcm_16000'},asr:{user_input_audio_format:'pcm_16000'}},platform_settings:{auth:{enable_auth:true},privacy:{record_voice:true,retention_days:30}}})};}});assert.equal((await h.request('start',{memory:JSON.stringify({sessions:[]})})).status,502);assert.equal(calls,1);await h.service.close();});

test('typed video messages require the matching session and never start a paid session',async()=>{
 const h=fixture();assert.equal((await h.request('message',{text:'hello'})).status,410);assert.equal(h.calls.length,0);
 await h.request('start');const count=h.calls.length;
 assert.equal((await h.request('message',{text:'hello',previewId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'})).status,410);
 assert.equal((await h.request('message',{text:'x'.repeat(4001)})).status,400);
 // Without a ready relay, the typed draft remains with the client for retry.
 assert.equal((await h.request('message',{text:'hello'})).status,409);assert.equal(h.calls.length,count);
 h.revoke();assert.equal((await h.request('message',{text:'hello'})).status,403);await h.service.close();
});

test('heartbeat closes a dead voice bridge and returns final transcript instead of renewing a silent paid session',async()=>{
 let closed=false,bridgeClosed=0;const events=[{cursor:1,role:'agent',message:'final words'}];
 const h=fixture({relayOrigin:'https://vaultlix.com',memoryRelayFactory:()=>({issue:()=>({url:'wss://vaultlix.com/ws/nexa-video-agent?ticket=test',isClosed:()=>closed,eventsSince:()=>events,close(){bridgeClosed++;}}),close(){}})});
 assert.equal((await h.request('start')).status,200);assert.equal((await h.request('heartbeat')).status,200);closed=true;const ended=await h.request('heartbeat');assert.equal(ended.status,410);assert.match(ended.body.error,/voice connection ended/);assert.deepEqual(ended.body.events,events);assert.equal(h.calls.at(-1).opts.method,'DELETE');assert.equal(bridgeClosed,1);assert.equal((await h.request('heartbeat')).status,410);await h.service.close();
});
