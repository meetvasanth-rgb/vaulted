'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
function harness(sdk){
 const listeners={},states=[],timeouts=[],intervals=[];const context=vm.createContext({URL,AbortController,setTimeout:(fn,delay)=>{timeouts.push(delay);return setTimeout(fn,delay);},clearTimeout,setInterval:(fn,delay)=>{intervals.push({fn,delay});return setInterval(fn,delay);},clearInterval,navigator:{mediaDevices:{getUserMedia(){}}},document:{hidden:false,addEventListener:(name,fn)=>listeners[name]=fn},window:{location:{href:'https://vaultlix.com/'},addEventListener:(name,fn)=>listeners[name]=fn}});
 vm.runInContext(fs.readFileSync(require.resolve('../client/vaisha-voice-controller.js'),'utf8').replace('export function createVoiceController','function createVoiceController')+'\nthis.create=createVoiceController;',context);
 return {api:context.create(sdk),states,listeners,context,timeouts,intervals,options:{credentials:{accountId:'a'.repeat(64),sessionToken:'local-account-token'},canContinue:()=>true,onState:s=>states.push(s)}};
}
test('ElevenLabs client uses only the local relay and passes credentials in its first message options',async()=>{
 let config,ended=false;const h=harness({async startSession(options){config=options;return {async endSession(){ended=true;},setMicMuted(){}};}});
 await h.api.start(h.options);assert.equal(config.signedUrl,'wss://vaultlix.com/ws/vaisha-voice');assert.ok(!config.signedUrl.includes('token'));
 assert.equal(config.dynamicVariables.vaultlix_session,'local-account-token');assert.equal(config.dynamicVariables.vaultlix_voice,'meera');h.api.end();assert.equal(ended,true);assert.equal(config.signal.aborted,true);
});
test('backgrounding ends live voice and muted controls use the SDK microphone control',async()=>{
 let muted,ended=false;const h=harness({async startSession(){return {setMicMuted(value){muted=value;},async endSession(){ended=true;}};}});
 await h.api.start(h.options);h.api.mute();assert.equal(muted,true);h.context.document.hidden=true;h.listeners.visibilitychange();assert.equal(ended,true);assert.equal(h.states.at(-1).active,false);
});
test('late SDK setup after closing is immediately ended and cannot resurrect voice',async()=>{
 let release,ended=false;const h=harness({startSession:()=>new Promise(resolve=>release=resolve)});const pending=h.api.start(h.options);
 h.api.end();release({async endSession(){ended=true;}});await pending;assert.equal(ended,true);assert.equal(h.states.at(-1).active,false);
});
test('revoked-access close reasons are shown without displaying provider internals',async()=>{
 let options;const h=harness({async startSession(value){options=value;return {async endSession(){}};}});await h.api.start(h.options);
 options.onDisconnect({closeReason:'Voice access was revoked.'});assert.equal(h.states.at(-1).status,'Voice access was revoked.');
});

test('selected Nilan voice is passed to the local relay',async()=>{
 let config;const h=harness({async startSession(options){config=options;return {async endSession(){}};}});
 await h.api.start({...h.options,voice:'nilan'});assert.equal(config.dynamicVariables.vaultlix_voice,'nilan');h.api.end();
});

test('connected voice has no client-side conversation-duration timeout',async()=>{
 const h=harness({async startSession(){return {async endSession(){}};}});await h.api.start(h.options);
 assert.deepEqual(h.timeouts,[45000]);h.api.end();
});

test('remembered context stays in the authenticated first packet and transcript callbacks stop after closing',async()=>{
 let config;const seen=[];const h=harness({async startSession(value){config=value;return {async endSession(){}};}});const memory=JSON.stringify({sessions:[{summary:'prefers Tamil',turns:[]}]});
 await h.api.start({...h.options,memory,onTranscript:m=>seen.push(m)});assert.equal(config.dynamicVariables.vaultlix_memory,memory);assert.ok(!config.signedUrl.includes('Tamil'));config.onMessage({role:'user',message:'hello'});assert.equal(seen.length,1);h.api.end();config.onMessage({role:'agent',message:'late'});assert.equal(seen.length,1);
});

test('Android voice keeps the display awake, renews its lease and releases it on End',async()=>{
 let config;const calls=[];const h=harness({async startSession(options){config=options;return {async endSession(){}};}});
 h.context.window.VaultlixAndroid={setNexaScreenAwake:value=>calls.push(value),supportsNativeNexaVoice:()=>true,nexaVoice:()=>assert.fail('Legacy background microphone must not start')};
 await h.api.start(h.options);assert.deepEqual(calls,[true]);assert.equal(config.useWakeLock,true);
 h.intervals.find(i=>i.delay===10000).fn();assert.deepEqual(calls,[true,true]);h.api.end();assert.deepEqual(calls,[true,true,false]);
});
test('iOS foreground voice requests and releases only the screen-awake bridge',async()=>{
 const commands=[];let config;const h=harness({async startSession(options){config=options;return {async endSession(){}};}});
 h.context.window.__vaultlixNexaBackgroundVoice=true;
 h.context.window.webkit={messageHandlers:{vaultlixCall:{postMessage:c=>commands.push(c)}}};
 await h.api.start(h.options);assert.equal(config.useWakeLock,true);assert.deepEqual(JSON.parse(JSON.stringify(commands)),[{action:'nexaScreenAwake',active:true}]);
 h.context.document.hidden=true;h.listeners.visibilitychange();assert.equal(commands.at(-1).active,false);assert.equal(h.states.at(-1).active,false);
});
test('failed or cancelled setup restores automatic screen locking and late SDK setup cannot reacquire it',async()=>{
 for(const failure of [false,true]){
  let release;const calls=[];const h=harness({startSession:()=>failure?Promise.reject(Error('offline')):new Promise(r=>release=r)});
  h.context.window.VaultlixAndroid={setNexaScreenAwake:value=>calls.push(value)};
  const pending=h.api.start(h.options);if(!failure){h.api.end();release({async endSession(){}});}await pending;
  assert.deepEqual(calls,[true,false]);assert.equal(h.states.at(-1).active,false);
 }
});
test('backgrounding ends the foreground microphone and restores normal display locking',async()=>{
 let ended=false;const calls=[];const h=harness({async startSession(){return {async endSession(){ended=true;}};}});
 h.context.window.VaultlixAndroid={setNexaScreenAwake:value=>calls.push(value)};
 await h.api.start(h.options);h.context.document.hidden=true;h.listeners.visibilitychange();assert.equal(ended,true);assert.deepEqual(calls,[true,false]);
});

test('typed messages use the active managed conversation and ending awaits microphone cleanup',async()=>{
 const sent=[];let finish;const h=harness({async startSession(){return {sendUserMessage:text=>sent.push(text),endSession:()=>new Promise(r=>finish=r)};}});
 assert.equal(h.api.sendText('before connecting'),false);await h.api.start(h.options);assert.equal(h.api.sendText('  Continue our plan  '),true);assert.deepEqual(sent,['Continue our plan']);assert.equal(h.api.sendText('x'.repeat(4001)),false);
 h.api.end();let closed=false;const p=h.api.waitForEnd().then(()=>closed=true);await Promise.resolve();assert.equal(closed,false);assert.equal(h.api.sendText('after end'),false);finish();await p;assert.equal(closed,true);
});
