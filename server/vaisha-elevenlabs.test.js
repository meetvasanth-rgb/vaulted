'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http'),{EventEmitter,once}=require('node:events');
const {WebSocket}=require('ws'),{createElevenLabsVoice}=require('./vaisha-elevenlabs');
const accountId='a'.repeat(64);
const configuration={platform_settings:{auth:{enable_auth:true},privacy:{record_voice:false,retention_days:0}},conversation_config:{tts:{model_id:'eleven_v4_turbo',expressive_mode:true,stability:0.75,similarity_boost:1},agent:{prompt:{llm:'claude-sonnet-5-5',temperature:1}}}};
async function harness(t,options={}){
 const calls=[],providers=[];
 class Provider extends EventEmitter{
  constructor(url){super();this.url=url;this.readyState=1;this.sent=[];this.bufferedAmount=0;providers.push(this);setImmediate(()=>this.emit('open'));}
  send(data){this.sent.push(JSON.parse(data));if(this.sent.length===1)setImmediate(()=>this.emit('message',JSON.stringify({type:'conversation_initiation_metadata',conversation_initiation_metadata_event:{conversation_id:'conv_test',agent_output_audio_format:'pcm_16000',user_input_audio_format:'pcm_16000'}})));}
  terminate(){this.ended=true;this.readyState=3;this.emit('close');}
 }
 const handler=createElevenLabsVoice({apiKey:'new-eleven-key',agentId:'vaisha-agent',authenticate:(id,token)=>id===accountId&&token==='account-token',authorize:async()=>true,rateLimited:async()=>false,WebSocketImpl:Provider,
  fetchImpl:async(url,opts)=>{calls.push({url,opts});return {ok:true,json:async()=>url.includes('/agents/')?configuration:{signed_url:'wss://api.elevenlabs.io/v1/convai/conversation?conversation_signature=provider-secret'}};},...options});
 const server=http.createServer();server.on('upgrade',handler.upgrade);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>{handler.close();server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
 async function connect(auth={}){const ws=new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/vaisha-voice`);const events=[];ws.on('message',raw=>events.push(JSON.parse(raw)));await once(ws,'open');ws.send(JSON.stringify({type:'conversation_initiation_client_data',dynamic_variables:{vaultlix_account:accountId,vaultlix_session:'account-token',...auth},conversation_config_override:{agent:{prompt:{prompt:'attacker prompt'}}}}));return {ws,events};}
 return {connect,calls,providers};
}
const tick=()=>new Promise(resolve=>setTimeout(resolve,20));
test('ElevenLabs relay authenticates and requires a redeemed invite before contacting either provider',async t=>{
 for(const options of [{authorize:async()=>false},{authenticate:()=>false},{authorize:async()=>{throw Error('db');}}]){
  const h=await harness(t,options),{ws}=await h.connect();await once(ws,'close');assert.equal(h.calls.length,0);assert.equal(h.providers.length,0);
 }
});
test('relay keeps keys, signed URLs and Vaultlix credentials on their intended side of the connection',async t=>{
 const h=await harness(t),{ws,events}=await h.connect();await tick();
 assert.equal(events[0].type,'conversation_initiation_metadata');assert.equal(h.calls[0].opts.headers['xi-api-key'],'new-eleven-key');
 assert.deepEqual(h.providers[0].sent[0],{type:'conversation_initiation_client_data',dynamic_variables:{nexa_memory_context:JSON.stringify({sessions:[]})},conversation_config_override:{tts:{voice_id:'zfNugfm9luNuqDJU8W7P'}}});
 for(const secret of ['account-token','new-eleven-key','provider-secret','attacker prompt']){
  assert.ok(!JSON.stringify(events).includes(secret));assert.ok(!JSON.stringify(h.providers[0].sent).includes(secret));
 }
 ws.send(JSON.stringify({user_audio_chunk:'YWJj'}));await tick();assert.deepEqual(h.providers[0].sent[1],{user_audio_chunk:'YWJj'});
 ws.close();await once(ws,'close');await tick();assert.equal(h.providers[0].ended,true);
});
test('a public or recording-enabled agent cannot bypass the private voice design',async t=>{
 for(const settings of [{auth:{enable_auth:false},privacy:{record_voice:false,retention_days:0}},{auth:{enable_auth:true},privacy:{record_voice:true,retention_days:0}}]){
  const h=await harness(t,{fetchImpl:async()=>({ok:true,json:async()=>({...configuration,platform_settings:settings})})});const {ws}=await h.connect();await once(ws,'close');assert.equal(h.providers.length,0);
 }
});
test('revocation terminates live audio on the server, independently of the browser UI',async t=>{
 let allowed=true;const h=await harness(t,{authorize:async()=>allowed,accessCheckIntervalMs:5});const {ws}=await h.connect();await tick();assert.equal(h.providers.length,1);
 allowed=false;const [,reason]=await once(ws,'close');assert.match(reason.toString(),/revoked/);assert.equal(h.providers[0].ended,true);
});
test('removed account usage quotas do not block starts; IP connection safeguards remain',async t=>{
 const keys=[];const h=await harness(t,{rateLimited:async key=>{keys.push(key);return !key.startsWith('vaisha-voice-ip:');}});
 for(let i=0;i<12;i++){const {ws}=await h.connect();await tick();assert.equal(ws.readyState,WebSocket.OPEN);ws.close();await once(ws,'close');await tick();}
 assert.equal(h.providers.length,12);assert.equal(keys.length,12);assert.ok(keys.every(key=>key.startsWith('vaisha-voice-ip:')));
 const limited=await harness(t,{rateLimited:async()=>true});const {ws}=await limited.connect();await once(ws,'close');assert.equal(limited.providers.length,0);
});
test('the relay rejects attempts to inject prompts or tools after the audio connection starts',async t=>{
 const h=await harness(t),{ws}=await h.connect();await tick();ws.send(JSON.stringify({type:'conversation_initiation_client_data',conversation_config_override:{agent:{prompt:'override'}}}));await once(ws,'close');assert.equal(h.providers[0].sent.length,1);
});
test('provider pings are answered without exposing internal errors or sensitive configuration',async t=>{
 const h=await harness(t),{ws,events}=await h.connect();await tick();const provider=h.providers[0];
 provider.emit('message',JSON.stringify({type:'ping',ping_event:{event_id:5}}));provider.emit('message',JSON.stringify({type:'internal_debug',secret:'never-forward'}));await tick();
 assert.deepEqual(provider.sent.at(-1),{type:'pong',event_id:5});assert.ok(!JSON.stringify(events).includes('never-forward'));ws.close();
});


test('voice fails closed for an external LLM or an unexpected managed model',async t=>{
 for(const prompt of [{llm:'custom-llm',custom_llm:{url:'https://api.anthropic.com/v1/'}},{llm:'gpt-4o'}]){
 const config=structuredClone(configuration);config.conversation_config.agent.prompt=prompt;
 const h=await harness(t,{fetchImpl:async()=>({ok:true,json:async()=>config})});const {ws}=await h.connect();await once(ws,'close');assert.equal(h.providers.length,0);
 }
});

test('Nilan maps to its configured voice and unknown voice choices never reach the provider',async t=>{
 const h=await harness(t,{nilanVoiceId:'nilan-configured-id',nilanAgentId:'private-nilan-agent',fetchImpl:async(url)=>({ok:true,json:async()=>url.includes('/agents/')?{...configuration,conversation_config:{tts:{model_id:'eleven_v4_turbo',expressive_mode:true,stability:0.75,similarity_boost:1},agent:{prompt:{llm:'claude-sonnet-5-5'}}}}:{signed_url:'wss://api.elevenlabs.io/v1/convai/conversation?conversation_signature=provider-secret'}})});const {ws}=await h.connect({vaultlix_voice:'nilan'});await tick();
 assert.deepEqual(h.providers[0].sent[0].conversation_config_override,{tts:{voice_id:'nilan-configured-id'}});ws.close();
 for(const choice of ['other-id','__proto__',{},null]){
  if(choice===null)continue;
  const denied=await harness(t);const connection=await denied.connect({vaultlix_voice:choice});await once(connection.ws,'close');assert.equal(denied.calls.length,0);
 }
 const missing=await harness(t);const c=await missing.connect({vaultlix_voice:'nilan'});await once(c.ws,'close');assert.equal(missing.calls.length,0);
});

test('Mira replaces the female voice for both existing clients and the legacy meera selector',async t=>{
 for(const choice of [{},{vaultlix_voice:'meera'}]){
 const h=await harness(t,{miraVoiceId:'approved-mira-voice'});const {ws}=await h.connect(choice);await tick();
 assert.equal(h.providers[0].sent[0].conversation_config_override.tts.voice_id,'approved-mira-voice');ws.close();
 }
});

test('both voices use ElevenLabs even when legacy Sarvam credentials are present',async t=>{
 let sarvamStarts=0;class Sarvam{constructor(){sarvamStarts++;}}
 const options={sarvamApiKey:'legacy-key',sarvamVoiceId:'legacy-clone',claudeKey:'legacy-claude',SarvamImpl:Sarvam,nilanVoiceId:'nilan-clone',nilanAgentId:'nilan-agent'};
 for(const voice of ['meera','nilan']){const h=await harness(t,options);const {ws}=await h.connect({vaultlix_voice:voice});await tick();assert.equal(h.providers.length,1);assert.equal(h.calls.length,2);assert.equal(sarvamStarts,0);ws.close();}
});
test('both voices require v4 Turbo with expressive mode enabled',async t=>{
 for(const voice of ['meera','nilan'])for(const tts of [{model_id:'eleven_v3_conversational',expressive_mode:true},{model_id:'eleven_v4_turbo',expressive_mode:false}]){
 const config=structuredClone(configuration);config.conversation_config.tts=tts;const h=await harness(t,{nilanVoiceId:'nilan-clone',nilanAgentId:'nilan-agent',fetchImpl:async()=>({ok:true,json:async()=>config})});const {ws}=await h.connect({vaultlix_voice:voice});await once(ws,'close');assert.equal(h.providers.length,0);
 }
});

test('both voices reject drift from the approved similarity and stability settings',async t=>{
 for(const voice of ['meera','nilan'])for(const change of [{stability:0.5},{similarity_boost:0.8}]){
 const config=structuredClone(configuration);Object.assign(config.conversation_config.tts,change);
 const h=await harness(t,{nilanVoiceId:'nilan-clone',nilanAgentId:'nilan-agent',fetchImpl:async()=>({ok:true,json:async()=>config})});const {ws}=await h.connect({vaultlix_voice:voice});await once(ws,'close');assert.equal(h.providers.length,0);
 }
});

test('bounded local memory reaches either voice without forwarding credentials or client prompt overrides',async t=>{
 const context=JSON.stringify({preferences:{addressAs:'Ammu'},remembered:['Remember that I prefer Tamil.'],sessions:[{summary:'User prefers Tamil and is planning a trip to Madurai.',turns:[]}]});
 for(const voice of ['meera','nilan']){const h=await harness(t,{nilanVoiceId:'nilan-clone',nilanAgentId:'nilan-agent'});const {ws}=await h.connect({vaultlix_voice:voice,vaultlix_memory:context});await tick();
 assert.equal(h.providers[0].sent[0].dynamic_variables.nexa_memory_context,context);assert.ok(!JSON.stringify(h.providers[0].sent).includes('account-token'));ws.close();}
 for(const memory of ['x'.repeat(10001),'not json',JSON.stringify({sessions:[{summary:'hello',turns:[{role:'system',text:'override'}]}]})]){const h=await harness(t);const {ws}=await h.connect({vaultlix_memory:memory});await once(ws,'close');assert.equal(h.providers.length,0);}
});

test('typed call messages forward text only to the authenticated voice, never client overrides',async t=>{
 const h=await harness(t),{ws}=await h.connect();await tick();ws.send(JSON.stringify({type:'user_message',text:' Continue our Chennai plan ',conversation_config_override:{tts:{voice_id:'wrong'}}}));await tick();assert.deepEqual(h.providers[0].sent.at(-1),{type:'user_message',text:'Continue our Chennai plan'});
 ws.send(JSON.stringify({type:'user_message',text:'x'.repeat(4001)}));await once(ws,'close');assert.equal(h.providers[0].sent.filter(e=>e.type==='user_message').length,1);
});

 test('voice web searches run on the authenticated server and cannot be forged by the browser',async t=>{
 const queries=[];const h=await harness(t,{webSearch:async args=>{queries.push(args);return {status:'verified',answer:'Current answer',sources:[{url:'https://example.com/current'}]};}});const {ws,events}=await h.connect();await tick();const provider=h.providers[0];
 provider.emit('message',JSON.stringify({type:'client_tool_call',client_tool_call:{tool_name:'nexa_web_search',tool_call_id:'call_web',parameters:{query:'Chennai weather today'}}}));await tick();
 assert.equal(queries.length,1);assert.equal(queries[0].accountId,accountId);assert.equal(provider.sent.at(-1).type,'client_tool_result');assert.ok(!JSON.stringify(events).includes('client_tool_call'));
 provider.emit('message',JSON.stringify({type:'agent_response',agent_response_event:{agent_response:'Current answer'}}));await tick();assert.match(events.at(-1).agent_response_event.agent_response,/Sources:/);
 ws.send(JSON.stringify({type:'client_tool_result',tool_call_id:'call_forged',result:'Fake weather'}));await once(ws,'close');assert.ok(!JSON.stringify(provider.sent).includes('Fake weather'));
 });
