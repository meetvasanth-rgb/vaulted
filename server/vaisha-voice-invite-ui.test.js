'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
function harness(fetchImpl){
  const nodes=new Map();const node=key=>{if(!nodes.has(key))nodes.set(key,{hidden:true,value:'',textContent:'',disabled:false,focus(){this.focused=true;},blur(){},replaceChildren(){},setAttribute(){},classList:{toggle(){},remove(){}}});return nodes.get(key);};
  const panel=node('panel');panel.hidden=false;panel.querySelector=node;panel.querySelectorAll=()=>[];node('.vaisha-voice-invite').querySelector=node;
  const states={loads:0,starts:0};
  const document={hidden:false,body:{classList:{remove(){}}},getElementById:()=>null,createElement:()=>({}),head:{appendChild(){states.loads++;}}};
  const context=vm.createContext({AbortController,setTimeout,clearTimeout,document,fetch:fetchImpl,window:{VaultlixVaishaVoice:{async start(){states.starts++;},end(){}}}});
  const code=fs.readFileSync(require.resolve('../client/vaisha.js'),'utf8').replace('  window.VaultlixVaisha = { open, close, reset };',`  panel=__panel;input=__node('textarea');composer=__panel;send=__node('send');stop=__node('stop');errorBox=__node('error');statusLine=__node('status');
    owner='a'.repeat(64);bridge={getAccount:()=>({accountId:owner,sessionToken:'token'}),isLocked:()=>false};configured=true;
    window.testVoice={bindMemory:memory=>{voiceMemory=memory;return videoMemoryCallbacks(memory);},forgetVoiceMemory,startVoice,redeemVoiceCode,clearVoiceInvite,close,permitModule:()=>{voiceModulePromise=Promise.resolve();},pending:()=>voiceStartPending};`);
  context.__panel=panel;context.__node=node;vm.runInContext(code,context);
  return {api:context.window.testVoice,node,panel,states,document};
}
test('uninvited user sees code entry before any voice script or microphone starts',async()=>{
  const requests=[];const h=harness(async(url,options)=>{requests.push({url,body:JSON.parse(options.body)});return {ok:true,json:async()=>({allowed:false,configured:true})};});
  await h.api.startVoice();assert.equal(h.node('.vaisha-voice-invite').hidden,false);assert.equal(h.states.loads,0);assert.equal(h.states.starts,0);
  assert.equal(requests[0].url,'/api/vaisha/voice/access');assert.equal(requests[0].body.sessionToken,'token');assert.equal(h.api.pending(),false);
});
test('redemption clears the code and enables a later tap without starting the microphone automatically',async()=>{
  const h=harness(async()=>({ok:true,json:async()=>({allowed:true})}));h.node('#vaisha-voice-code').value='VAISHA-ABCD-EFGH-JKLM-NPQR';
  await h.api.redeemVoiceCode();assert.equal(h.node('#vaisha-voice-code').value,'');assert.equal(h.node('.vaisha-voice-invite').hidden,true);assert.equal(h.states.starts,0);assert.match(h.node('status').textContent,/Voice enabled/);
});
test('an allowed account can start live voice; the server is checked on every start',async()=>{
  let checks=0;const h=harness(async()=>{checks++;return {ok:true,json:async()=>({allowed:true,configured:true})};});h.api.permitModule();
  await h.api.startVoice();await h.api.startVoice();assert.equal(checks,2);assert.equal(h.states.starts,2);
});
test('closing Vaisha while access is being checked prevents a late microphone start',async()=>{
  let release;const h=harness(()=>new Promise(resolve=>release=resolve));h.api.permitModule();
  const pending=h.api.startVoice();h.api.close();release({ok:true,json:async()=>({allowed:true,configured:true})});await pending;
  assert.equal(h.states.starts,0);assert.equal(h.node('#vaisha-voice-code').value,'');assert.equal(h.api.pending(),false);
});
test('an old access request cannot clear a newer pending flow after cancellation',async()=>{
  const releases=[];const h=harness(()=>new Promise(resolve=>releases.push(resolve)));
  const old=h.api.startVoice();h.api.clearVoiceInvite();const current=h.api.startVoice();
  releases[0]({ok:true,json:async()=>({allowed:false,configured:true})});await old;assert.equal(h.api.pending(),true);
  releases[1]({ok:true,json:async()=>({allowed:false,configured:true})});await current;assert.equal(h.api.pending(),false);
});

test('clearing voice memory defeats final video transcript responses still in flight',()=>{const h=harness(async()=>({ok:true,json:async()=>({})}));let recorded=0,finished=0,cleared=0;const m={record(){recorded++;},finish(){finished++;},clear(){cleared++;},snapshot:()=>({sessions:[]})};const callbacks=h.api.bindMemory(m);callbacks.onTranscript({role:'user',message:'Call me Ammu'});assert.equal(recorded,1);h.api.forgetVoiceMemory(true);callbacks.onTranscript({role:'user',message:'old response'});callbacks.onMemoryFinish();assert.equal(recorded,1);assert.equal(finished,0);assert.equal(cleared,1);});
test('a video transcript cannot cross into another account memory instance',()=>{const h=harness(async()=>({ok:true,json:async()=>({})}));let recorded=0;const old=h.api.bindMemory({record(){recorded++;}});h.api.bindMemory({record(){throw Error('wrong account');}});old.onTranscript({role:'user',message:'old account'});assert.equal(recorded,0);});
