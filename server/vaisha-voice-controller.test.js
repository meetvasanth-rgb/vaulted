'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
function harness(sdk){
 const listeners={},states=[],timeouts=[];const context=vm.createContext({URL,AbortController,setTimeout:(fn,delay)=>{timeouts.push(delay);return setTimeout(fn,delay);},clearTimeout,setInterval,clearInterval,navigator:{mediaDevices:{getUserMedia(){}}},document:{hidden:false,addEventListener:(name,fn)=>listeners[name]=fn},window:{location:{href:'https://vaultlix.com/'},addEventListener:(name,fn)=>listeners[name]=fn}});
 vm.runInContext(fs.readFileSync(require.resolve('../client/vaisha-voice-controller.js'),'utf8').replaceAll('export function ', 'function ')+'\nthis.create=createVoiceController;',context);
 return {api:context.create(sdk),states,listeners,context,timeouts,options:{credentials:{accountId:'a'.repeat(64),sessionToken:'local-account-token'},canContinue:()=>true,onState:s=>states.push(s)}};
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

test('native voice survives screen lock and page hiding, without starting the browser mic',async()=>{
 let browserStarts=0;const h=harness({async startSession(){browserStarts++;}}),commands=[],transcripts=[];
 h.context.crypto={randomUUID:()=> 'native-session'};
 h.context.window.VaultlixAndroid={supportsNativeNexaVoice:()=>true,nexaVoice:payload=>commands.push(JSON.parse(payload))};
 await h.api.start({...h.options,onTranscript:m=>transcripts.push(m)});
 assert.equal(browserStarts,0);assert.equal(h.api.nativeActive,true);assert.equal(commands[0].sessionToken,'local-account-token');
 h.context.document.hidden=true;h.listeners.visibilitychange();h.listeners.pagehide();
 assert.equal(h.api.nativeActive,true);assert.equal(commands.length,1);
 h.listeners['vaultlix:nexa-voice']({detail:{id:'native-session',role:'user',text:'Call me Ammu',eventId:3,state:'listening'}});
 assert.equal(transcripts[0].message,'Call me Ammu');
 h.listeners['vaultlix:nexa-voice']({detail:{id:'native-session',role:'user',text:'Call me Ammu',eventId:3}});
 assert.equal(transcripts.length,1);
 h.api.mute();assert.equal(commands.at(-1).muted,true);h.api.end();assert.equal(commands.at(-1).action,'end');assert.equal(h.api.nativeActive,false);
});

test('native callbacks from an ended session cannot restore audio or memory',async()=>{
 const h=harness({}),commands=[],messages=[];h.context.crypto={randomUUID:()=> 'native-session'};
 h.context.window.__vaultlixNexaBackgroundVoice=true;
 h.context.window.webkit={messageHandlers:{vaultlixCall:{postMessage:p=>commands.push(JSON.parse(p.payload))}}};
 await h.api.start({...h.options,onTranscript:m=>messages.push(m)});h.api.end();
 h.listeners['vaultlix:nexa-voice']({detail:{id:'native-session',role:'agent',text:'late reply'}});
 assert.equal(messages.length,0);assert.equal(h.states.at(-1).active,false);assert.equal(commands.at(-1).action,'end');
});

test('native voice ends when account or manual-lock permission is revoked',async()=>{
 const h=harness({}),commands=[];let allowed=true;h.context.crypto={randomUUID:()=> 'native-session'};
 h.context.window.VaultlixAndroid={supportsNativeNexaVoice:()=>true,nexaVoice:p=>commands.push(JSON.parse(p))};
 await h.api.start({...h.options,canContinue:()=>allowed});allowed=false;
 h.listeners['vaultlix:nexa-voice']({detail:{id:'native-session',state:'speaking'}});
 assert.equal(commands.at(-1).action,'end');assert.equal(h.api.nativeActive,false);
});

test('automatic App Lock keeps only native voice alive; manual locking always resets Nexa',()=>{
 const source=fs.readFileSync(require.resolve('../client/index.html'),'utf8');
 const code=source.slice(source.indexOf('function activateAppLock(manual = false)'),source.indexOf('function quickLockFromHeader()'));
 for(const [native,manual,expectedResets] of [[true,false,0],[false,false,1],[true,true,1]]){
  let resets=0,covered=0;
  const c=vm.createContext({appLockConfigured:()=>true,openAppLockSettings(){},closeSettings(){},quickLockActive:false,quickLockUnlocking:false,QUICK_LOCK_KEY:'lock',sessionStorage:{setItem(){}},appLockWaitCopy:()=>'',renderQuickLock:()=>covered++,revokeVoiceNotePlayback(){},document:{getElementById:()=>null},finishNativeIOSCallOverAppLock(){},rooms:new Map(),clearAndroidCallNotifications(){},requestAppLockPasscodeFocus(){},window:{VaultlixVaisha:{suspendForAppLock:()=>native,reset:()=>resets++}}});
  vm.runInContext(code,c);c.activateAppLock(manual);assert.equal(resets,expectedResets);assert.equal(covered,1);assert.equal(c.quickLockActive,true);
 }
});
