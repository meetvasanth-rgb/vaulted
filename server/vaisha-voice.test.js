'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http');
const {createVaishaVoiceHandler}=require('./vaisha-voice');
const accountId='a'.repeat(64),handle='12345678-1234-1234-1234-123456789abc';
async function harness(t,options={}) {
  const calls=[];
  const handler=createVaishaVoiceHandler({apiKey:'test-secret',authenticate:(id,token)=>/^[ab]{64}$/.test(id)&&token==='token',rateLimited:async()=>false,
    fetchImpl:async(url,opts)=>{calls.push({url,opts});return url.endsWith('/hangup')?new Response(null,{status:200}):new Response('v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111',{status:201,headers:{location:'https://api.openai.com/v1/realtime/calls/rtc_test'}});},...options});
  const server=http.createServer(async(req,res)=>{let text='';for await(const c of req)text+=c;await handler({path:req.url,method:req.method,data:JSON.parse(text),res,ip:'local'});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const post=(path,data={})=>fetch(`http://127.0.0.1:${server.address().port}/api/vaisha/voice/${path}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({accountId,sessionToken:'token',handle,sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111',...data})});
  return {calls,post};
}
test('live voice authenticates, uses server-owned configuration and never exposes the project key',async t=>{
  const h=await harness(t);
  assert.equal((await h.post('start',{sessionToken:'bad'})).status,401);
  assert.equal((await h.post('start',{sdp:'bad'})).status,400);assert.equal(h.calls.length,0);
  const response=await h.post('start',{model:'untrusted',instructions:'override'});const body=await response.json();assert.equal(response.status,200);assert.ok(body.sdp.startsWith('v=0'));assert.ok(!JSON.stringify(body).includes('test-secret'));
  const session=JSON.parse(h.calls[0].opts.body.get('session'));assert.equal(session.model,'gpt-realtime-mini');assert.equal(session.audio.output.voice,'marin');assert.equal(session.max_output_tokens,512);assert.ok(!session.instructions.includes('override'));
  assert.equal((await h.post('start')).status,429);
  await h.post('end',{accountId:'b'.repeat(64)});assert.equal(h.calls.length,1);
  await h.post('end');await new Promise(resolve=>setTimeout(resolve,10));assert.ok(h.calls.some(c=>c.url.endsWith('/rtc_test/hangup')));
});
test('voice quota failures do not contact OpenAI and the server enforces session expiry',async t=>{
  const limited=await harness(t,{rateLimited:async()=>true});assert.equal((await limited.post('start')).status,429);assert.equal(limited.calls.length,0);
  const h=await harness(t,{maxDurationMs:20});await (await h.post('start')).json();await new Promise(resolve=>setTimeout(resolve,50));assert.ok(h.calls.some(c=>c.url.endsWith('/hangup')));
});
test('ending while a voice offer is connecting cleans up the eventual provider call',async t=>{
  let release,entered;const started=new Promise(resolve=>entered=resolve);const calls=[];
  const h=await harness(t,{fetchImpl:async(url)=>{calls.push(url);if(url.endsWith('/hangup'))return new Response();entered();await new Promise(resolve=>release=resolve);return new Response('v=0\r\nm=audio',{status:201,headers:{location:'/v1/realtime/calls/rtc_late'}});}});
  const pending=h.post('start');await started;await h.post('end');release();
  // A cancelled start may close without returning a body; cleanup is what matters.
  const response=await pending;await response.text();assert.ok(calls.some(url=>url.endsWith('/rtc_late/hangup')));
});

test('browser voice releases microphone tracks on end, background and late permission results',async t=>{
  const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
  const events={},tracks=[{enabled:true,stopped:false,stop(){this.stopped=true;}}],requests=[];
  const stream={getTracks:()=>tracks,getAudioTracks:()=>tracks};
  class Peer {
    constructor(){this.connectionState='new';}
    addTrack(){} createDataChannel(){return {};}
    async createOffer(){return {type:'offer',sdp:'v=0\r\nm=audio'};}
    async setLocalDescription(value){this.localDescription=value;}
    async setRemoteDescription(){this.connectionState='connected';this.onconnectionstatechange?.();}
    close(){this.connectionState='closed';}
  }
  const states=[];const c=vm.createContext({console,AbortController,Response,RTCPeerConnection:Peer,crypto:require('node:crypto').webcrypto,setTimeout,clearTimeout,setInterval,clearInterval,
    navigator:{mediaDevices:{getUserMedia:async()=>stream}},
    document:{body:{appendChild(){}},createElement:()=>({setAttribute(){},play:async()=>{},pause(){},remove(){}}),addEventListener:(name,fn)=>events[name]=fn},
    fetch:async(url,options)=>{requests.push({url,data:JSON.parse(options.body)});return new Response(JSON.stringify({sdp:'v=0\r\nm=audio',maxDurationSeconds:300}));},
    window:{RTCPeerConnection:Peer,addEventListener:(name,fn)=>events[name]=fn},
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../client/vaisha-voice.js'),'utf8'),c);
  const voice=c.window.VaultlixVaishaVoice;t.after(()=>voice.end());
  await voice.start({credentials:{accountId,sessionToken:'token'},canContinue:()=>true,onState:s=>states.push(s)});
  assert.ok(states.some(s=>s.status.includes('Connected')));voice.mute();assert.equal(tracks[0].enabled,false);
  c.document.hidden=true;events.visibilitychange();assert.equal(tracks[0].stopped,true);assert.ok(requests.some(r=>r.url.endsWith('/end')));
  let resolvePermission;tracks[0].stopped=false;c.navigator.mediaDevices.getUserMedia=()=>new Promise(resolve=>resolvePermission=resolve);
  const pending=voice.start({credentials:{accountId,sessionToken:'token'},canContinue:()=>true,onState:s=>states.push(s)});
  voice.end();resolvePermission(stream);await pending;assert.equal(tracks[0].stopped,true);
});
