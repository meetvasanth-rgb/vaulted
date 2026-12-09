'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createVaishaDictationHandler,audioInput}=require('./vaisha-dictation');
const accountId='a'.repeat(64),audio='data:audio/webm;base64,'+Buffer.from([0x1a,0x45,0xdf,0xa3,1,2,3,4]).toString('base64');
async function server(t,options={}) {
 const calls=[];const handler=createVaishaDictationHandler({apiKey:'secret',authenticate:(id,token)=>id===accountId&&token==='token',rateLimited:async()=>false,fetchImpl:async(url,opts)=>{calls.push({url,opts});return Response.json({text:'வணக்கம் Vaisha',providerId:'do not expose'});},...options});
 const s=http.createServer(async(req,res)=>{let text='';for await(const c of req)text+=c;await handler({method:req.method,data:JSON.parse(text),res,ip:'local'});});await new Promise(r=>s.listen(0,'127.0.0.1',r));t.after(()=>{s.closeAllConnections();return new Promise(r=>s.close(r));});
 return {calls,post:(extra={})=>fetch(`http://127.0.0.1:${s.address().port}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({accountId,sessionToken:'token',audio,durationMs:1000,...extra})})};
}
test('dictation checks authentication, audio bounds and format before calling OpenAI',async t=>{
 const h=await server(t);assert.equal((await h.post({sessionToken:'wrong'})).status,401);
 for(const bad of [{audio:'data:audio/webm;base64,aGVsbG8='},{durationMs:70000},{audio:'https://example.com/recording.webm'},{audio:'data:audio/wav;base64,aGVsbG8='}])assert.equal((await h.post(bad)).status,400);
 assert.equal(h.calls.length,0);const response=await h.post({model:'override',messages:[{content:'private chat'}]});assert.equal(response.status,200);assert.deepEqual(await response.json(),{text:'வணக்கம் Vaisha'});
 const body=h.calls[0].opts.body;assert.equal(body.get('model'),'gpt-transcribe');assert.equal(body.get('file').name,'voice.webm');assert.equal(body.get('messages'),null);assert.equal(body.get('accountId'),null);
 assert.equal(h.calls[0].url,'https://api.openai.com/v1/audio/transcriptions');
});
test('dictation limits and empty speech return clear failures without leaking provider errors',async t=>{
 const quota=await server(t,{rateLimited:async()=>true});assert.equal((await quota.post()).status,429);assert.equal(quota.calls.length,0);
 const empty=await server(t,{fetchImpl:async()=>Response.json({text:' '})});assert.equal((await empty.post()).status,422);
 const failure=await server(t,{fetchImpl:async()=>Response.json({error:'secret provider detail'},{status:400})});const r=await failure.post();assert.equal(r.status,502);assert.ok(!(await r.text()).includes('secret'));
});
function browser(t) {
 const events={},tracks=[{stopped:false,stop(){this.stopped=true;}}],states=[],requests=[],transcripts=[];
 class Recorder {
  static isTypeSupported(type){return type.startsWith('audio/webm');}
  constructor(){this.state='inactive';this.mimeType='audio/webm';}
  start(){this.state='recording';}
  stop(){this.state='inactive';this.ondataavailable?.({data:new Blob([new Uint8Array([0x1a,0x45,0xdf,0xa3,1,2])],{type:'audio/webm'})});this.onstop?.();}
 }
 class Reader {readAsDataURL(blob){blob.arrayBuffer().then(data=>{this.result='data:audio/webm;base64,'+Buffer.from(data).toString('base64');this.onload();});}}
 let now=1000;const c=vm.createContext({Blob,Uint8Array,AbortController,FileReader:Reader,MediaRecorder:Recorder,Date:{now:()=>now},setTimeout,clearTimeout,setInterval,clearInterval,
  navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>tracks})}},window:{MediaRecorder:Recorder,addEventListener:(n,fn)=>events[n]=fn},document:{addEventListener:(n,fn)=>events[n]=fn},
  fetch:async(url,opts)=>{requests.push({url,data:JSON.parse(opts.body)});return Response.json({text:'Recognised question'});},
 });vm.runInContext(fs.readFileSync(path.join(__dirname,'../client/vaisha-dictation.js'),'utf8'),c);
 const d=c.window.VaultlixVaishaDictation;t.after(()=>d.cancel());
 return {d,c,tracks,states,requests,transcripts,events,advance:ms=>now+=ms,options:{credentials:{accountId,sessionToken:'token'},canContinue:()=>true,onState:s=>states.push(s),onTranscript:text=>transcripts.push(text)}};
}
test('recording uploads only on the arrow, stop keeps a draft and cancel discards it',async t=>{
 const h=browser(t);await h.d.start(h.options);h.advance(1000);await h.d.stop();assert.equal(h.tracks[0].stopped,true);assert.equal(h.requests.length,0);assert.equal(h.states.at(-1).phase,'ready');
 h.d.cancel();assert.equal(h.requests.length,0);h.tracks[0].stopped=false;
 await h.d.start(h.options);h.advance(1000);await h.d.send();assert.equal(h.requests.length,1);assert.equal(h.requests[0].url,'/api/vaisha/transcribe');assert.deepEqual(h.transcripts,['Recognised question']);assert.equal(h.states.at(-1).active,false);
});
test('backgrounding and cancelling while permission is pending stop the microphone without upload',async t=>{
 const h=browser(t);await h.d.start(h.options);h.c.document.hidden=true;h.events.visibilitychange();assert.equal(h.tracks[0].stopped,true);assert.equal(h.requests.length,0);
 let resolve;h.tracks[0].stopped=false;h.c.document.hidden=false;h.c.navigator.mediaDevices.getUserMedia=()=>new Promise(r=>resolve=r);
 const pending=h.d.start(h.options);h.d.cancel();resolve({getTracks:()=>h.tracks});await pending;assert.equal(h.tracks[0].stopped,true);assert.equal(h.requests.length,0);
});
