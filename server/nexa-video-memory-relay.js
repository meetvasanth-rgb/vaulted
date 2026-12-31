'use strict';
const {randomBytes}=require('node:crypto');
const {WebSocket,WebSocketServer}=require('ws');
const {createWebToolSession}=require('./nexa-web-search');
const PUBLIC=new Set(['conversation_initiation_metadata','audio','interruption','agent_response','agent_response_correction','user_transcript','agent_response_complete']);
// Single-use provider tickets contain no account credentials or memory. Memory
// is injected server-side, and transcript text exists only in bounded RAM until End.
function createVideoMemoryRelay({webSearch,origin,WebSocketImpl=WebSocket,guardMs=15000,ticketMs=120000}){
 const tickets=new Map(),active=new Set();
 const wss=new WebSocketServer({noServer:true,maxPayload:256*1024,perMessageDeflate:false});
 function issue({accountId,signedUrl,voiceId,memory,valid,onClose=()=>{}}){
  const upstreamUrl=new URL(signedUrl);
  if(upstreamUrl.protocol!=='wss:'||upstreamUrl.hostname!=='api.elevenlabs.io'||upstreamUrl.pathname!=='/v1/convai/conversation')throw Error('Invalid voice endpoint');
  const base=new URL(origin);if(!['http:','https:'].includes(base.protocol))throw Error('Invalid relay origin');base.protocol=base.protocol==='https:'?'wss:':'ws:';base.pathname='/ws/nexa-video-agent';base.search='';
  const token=randomBytes(32).toString('hex');base.searchParams.set('ticket',token);
  let webTools,client,upstream,ended=false,ready=false,serial=0,queue=[],size=0,guardBusy=false;
  const events=[];const expiry=setTimeout(()=>close('ticket_expired'),ticketMs);expiry.unref?.();let guard,connectTimer;
  function close(reason='closed',code=null){if(ended)return;ended=true;tickets.delete(token);active.delete(close);clearTimeout(expiry);clearTimeout(connectTimer);clearInterval(guard);queue=[];webTools?.close();try{onClose({reason,code:Number.isInteger(code)?code:null});}catch{}upstream?.terminate();client?.terminate();}
  function record(role,text){if(typeof text!=='string'||!text.trim())return;const cursor=++serial;events.push({cursor,role,message:text.slice(0,1600),event_id:cursor});if(events.length>120)events.shift();}
  const ticket={valid,close,connect(ws){
   if(ended){ws.terminate();return;}clearTimeout(expiry);client=ws;active.add(close);
   connectTimer=setTimeout(()=>close('voice_setup_timeout'),20000);connectTimer.unref?.();
   guard=setInterval(async()=>{if(ended||guardBusy)return;guardBusy=true;try{if(!await valid())close();}catch{close();}finally{guardBusy=false;}},guardMs);guard.unref?.();
   client.on('close',code=>close('renderer_closed',code));client.on('error',()=>close('renderer_error'));
   let burstAt=Date.now(),burst=0;
   client.on('message',(raw,binary)=>{
    if(ended||binary)return close();if(Date.now()-burstAt>1000){burstAt=Date.now();burst=0;}if(++burst>120)return close();
    let m;try{m=JSON.parse(raw.toString());}catch{return close();}
    if(m.type==='conversation_initiation_client_data')return; // use only server-owned voice + context
    let outgoing;
    if(typeof m.user_audio_chunk==='string'&&m.user_audio_chunk.length<=48000&&/^[A-Za-z0-9+/]*={0,2}$/.test(m.user_audio_chunk))outgoing={user_audio_chunk:m.user_audio_chunk};
    else if(m.type==='user_activity')outgoing={type:'user_activity'};
    else if(m.type==='pong')return;
    else return;
    const data=JSON.stringify(outgoing);if(upstream?.readyState===WebSocket.OPEN){if(upstream.bufferedAmount>512*1024)return close();upstream.send(data);}else{size+=data.length;if(size>512*1024)return close();queue.push(data);}
   });
   upstream=new WebSocketImpl(upstreamUrl.href,{maxPayload:256*1024,perMessageDeflate:false,handshakeTimeout:10000});
   webTools=createWebToolSession({search:webSearch,accountId,valid:async()=>!ended&&await valid(),send:event=>{if(!ended&&upstream.readyState===WebSocket.OPEN&&upstream.bufferedAmount<512*1024)upstream.send(JSON.stringify(event));}});
   upstream.on('error',()=>close('voice_provider_error'));upstream.on('close',code=>close('voice_provider_closed',code));
   upstream.on('open',()=>{if(ended)return upstream.terminate();
    upstream.send(JSON.stringify({type:'conversation_initiation_client_data',dynamic_variables:{nexa_memory_context:memory},conversation_config_override:{tts:{voice_id:voiceId}}}));
    for(const packet of queue)upstream.send(packet);queue=[];size=0;
   });
   upstream.on('message',raw=>{
    if(ended)return;let m;try{m=JSON.parse(raw.toString());}catch{return close();}
    if(m.type==='ping'){if(upstream.readyState===WebSocket.OPEN)upstream.send(JSON.stringify({type:'pong',event_id:m.ping_event?.event_id}));return;}
    if(webTools.handle(m))return;
    m=webTools.decorate(m);
    if(m.type==='client_error')return close('voice_provider_rejected');if(!PUBLIC.has(m.type))return;
    if(m.type==='conversation_initiation_metadata'){ready=true;clearTimeout(connectTimer);}
    if(!ready)return;
    if(m.type==='user_transcript')record('user',m.user_transcription_event?.user_transcript);
    if(m.type==='agent_response')record('agent',m.agent_response_event?.agent_response);
    if(client.bufferedAmount>512*1024)return close();if(client.readyState===WebSocket.OPEN)client.send(JSON.stringify(m));
   });
  }};
  tickets.set(token,ticket);
  return {url:base.href,close,isClosed:()=>ended,sendText(text){if(ended||!ready||upstream?.readyState!==WebSocket.OPEN||upstream.bufferedAmount>512*1024||typeof text!=='string'||!text.trim()||text.length>4000)return false;upstream.send(JSON.stringify({type:'user_message',text:text.trim()}));return true;},eventsSince(cursor=0){return events.filter(e=>e.cursor>(Number.isSafeInteger(cursor)&&cursor>=0?cursor:0));}};
 }
 async function upgrade(req,socket,head){
  let token;try{token=new URL(req.url,'http://relay').searchParams.get('ticket');}catch{socket.destroy();return;}
  const ticket=tickets.get(token);if(!ticket){socket.destroy();return;}tickets.delete(token); // one connection per ticket, even during async auth
  try{if(!await ticket.valid()||socket.destroyed){ticket.close();socket.destroy();return;}wss.handleUpgrade(req,socket,head,ws=>ticket.connect(ws));}catch{ticket.close();socket.destroy();}
 }
 return {issue,upgrade,close(){for(const t of tickets.values())t.close();for(const stop of [...active])stop();wss.close();}};
}
module.exports={createVideoMemoryRelay};
