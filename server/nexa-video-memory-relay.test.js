const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http'),{EventEmitter,once}=require('node:events');
const {WebSocket}=require('ws');const {createVideoMemoryRelay}=require('./nexa-video-memory-relay');
async function setup(t,options={}){
 const upstreams=[];
 class Upstream extends EventEmitter{constructor(url){super();this.url=url;this.readyState=0;this.bufferedAmount=0;this.sent=[];upstreams.push(this);queueMicrotask(()=>{this.readyState=1;this.emit('open');});}send(raw){this.sent.push(JSON.parse(raw));}terminate(){this.readyState=3;this.emit('close');}}
 const server=http.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const relay=createVideoMemoryRelay({origin:'http://127.0.0.1:'+server.address().port,WebSocketImpl:Upstream,guardMs:10,...options});server.on('upgrade',(req,socket,head)=>relay.upgrade(req,socket,head));
 t.after(()=>{relay.close();server.close();server.closeAllConnections();});
 const memory=JSON.stringify({preferences:{addressAs:'Ammu'},sessions:[]});let allowed=true;
 const ticket=relay.issue({accountId:'a'.repeat(64),signedUrl:'wss://api.elevenlabs.io/v1/convai/conversation?authorization=provider-only',voiceId:'selected-voice',memory,valid:async()=>allowed});
 return {relay,ticket,upstreams,memory,revoke:()=>allowed=false};
}
test('provider receives the selected voice and account context, never client-injected overrides',async t=>{
 const h=await setup(t),client=new WebSocket(h.ticket.url);await once(client,'open');while(!h.upstreams[0]?.sent.length)await new Promise(r=>setImmediate(r));
 const up=h.upstreams[0],init=up.sent[0];assert.equal(init.dynamic_variables.nexa_memory_context,h.memory);assert.equal(init.conversation_config_override.tts.voice_id,'selected-voice');assert.equal(h.ticket.url.includes('Ammu'),false);assert.equal(h.ticket.url.includes('provider-only'),false);
 client.send(JSON.stringify({type:'conversation_initiation_client_data',dynamic_variables:{nexa_memory_context:'someone else'},conversation_config_override:{tts:{voice_id:'wrong'}}}));client.send(JSON.stringify({user_audio_chunk:'AAAA'}));
 await new Promise(r=>setTimeout(r,15));assert.equal(up.sent.filter(m=>m.type==='conversation_initiation_client_data').length,1);assert.equal(up.sent.at(-1).user_audio_chunk,'AAAA');client.terminate();
});
test('transcripts are role-labelled, bounded and available for the final local-memory save',async t=>{
 const h=await setup(t),client=new WebSocket(h.ticket.url);await once(client,'open');while(!h.upstreams[0]?.sent.length)await new Promise(r=>setImmediate(r));const up=h.upstreams[0];
 up.emit('message',Buffer.from(JSON.stringify({type:'conversation_initiation_metadata'})));
 up.emit('message',Buffer.from(JSON.stringify({type:'user_transcript',user_transcription_event:{user_transcript:'Call me Ammu'}})));
 up.emit('message',Buffer.from(JSON.stringify({type:'agent_response',agent_response_event:{agent_response:'Okay, Ammu'}})));
 const events=h.ticket.eventsSince();assert.deepEqual(events.map(e=>e.role),['user','agent']);assert.equal(events[0].message,'Call me Ammu');assert.equal(h.ticket.eventsSince(events[0].cursor).length,1);
 for(let n=0;n<130;n++)up.emit('message',Buffer.from(JSON.stringify({type:'agent_response',agent_response_event:{agent_response:'Text'}})));
 assert.equal(h.ticket.eventsSince().length,120);h.ticket.close();assert.equal(h.ticket.eventsSince().length,120);
});
test('tickets are single-use and revoking the account closes the voice connection',async t=>{
 const h=await setup(t),client=new WebSocket(h.ticket.url);await once(client,'open');const second=new WebSocket(h.ticket.url);const denied=new Promise(r=>second.on('error',r));await denied;assert.notEqual(second.readyState,1);
 const closed=new Promise(r=>client.once('close',r));h.revoke();await closed;assert.equal(h.upstreams[0].readyState,3);
});
test('unapproved upstream URLs cannot receive memory',t=>{const relay=createVideoMemoryRelay({origin:'https://vaultlix.com'});assert.throws(()=>relay.issue({signedUrl:'wss://example.com/private',voiceId:'voice',memory:'private',valid:async()=>true}));relay.close();});

test('typed video messages require a ready active relay and contain only user text',async t=>{
 const h=await setup(t);assert.equal(h.ticket.sendText('not connected'),false);const client=new WebSocket(h.ticket.url);await once(client,'open');while(!h.upstreams[0]?.sent.length)await new Promise(r=>setImmediate(r));const up=h.upstreams[0];assert.equal(h.ticket.sendText('not ready'),false);up.emit('message',Buffer.from(JSON.stringify({type:'conversation_initiation_metadata'})));
 assert.equal(h.ticket.sendText(' Continue our plan '),true);assert.deepEqual(up.sent.at(-1),{type:'user_message',text:'Continue our plan'});assert.equal(h.ticket.sendText('x'.repeat(4001)),false);h.ticket.close();assert.equal(h.ticket.sendText('after ending'),false);
});

test('closed upstreams are observable to heartbeat without exposing transcripts or provider reasons',async t=>{
 const h=await setup(t),client=new WebSocket(h.ticket.url);assert.equal(h.ticket.isClosed(),false);await once(client,'open');while(!h.upstreams[0]?.sent.length)await new Promise(r=>setImmediate(r));h.upstreams[0].emit('close',1006,Buffer.from('private provider detail'));assert.equal(h.ticket.isClosed(),true);assert.equal(h.ticket.sendText('retry'),false);
});

 test('video searches execute inside the server relay, preserving original audio and sourced transcript',async t=>{
 const queries=[];const h=await setup(t,{webSearch:async args=>{queries.push(args);return {status:'verified',answer:'Current result',sources:[{url:'https://example.com/current'}]};}});const client=new WebSocket(h.ticket.url);await once(client,'open');while(!h.upstreams[0]?.sent.length)await new Promise(r=>setImmediate(r));const up=h.upstreams[0];
 up.emit('message',JSON.stringify({type:'conversation_initiation_metadata'}));up.emit('message',JSON.stringify({type:'client_tool_call',client_tool_call:{tool_name:'nexa_web_search',tool_call_id:'call_video',parameters:{query:'Chennai weather'}}}));await new Promise(r=>setImmediate(r));
 assert.equal(queries[0].accountId,'a'.repeat(64));assert.equal(up.sent.at(-1).type,'client_tool_result');up.emit('message',JSON.stringify({type:'agent_response',agent_response_event:{agent_response:'Current result'}}));assert.match(h.ticket.eventsSince()[0].message,/Sources:/);h.ticket.close();
 });
