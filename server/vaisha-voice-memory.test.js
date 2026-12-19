'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {create,context}=require('../client/vaisha-memory');
const {memoryContext,createVoiceMemoryHandler}=require('./vaisha-voice-memory');
const tick=()=>new Promise(r=>setTimeout(r,5));
function device(options={}){let saved=null,counter=0;const writes=[];return {writes,get saved(){return saved;},memory:create({load:async()=>saved,save:async value=>{saved=JSON.parse(JSON.stringify(value));writes.push(saved);return true;},clear:()=>saved=null,summarize:async()=>null,id:()=>String(++counter),...options})};}
test('memory resumes across reconnects and voices, without storing greetings or audio',async()=>{
 const d=device();await d.memory.load();d.memory.start();d.memory.record({role:'agent',message:'greeting'});assert.equal(d.memory.snapshot().sessions.length,0);
 d.memory.record({role:'user',message:'Call me Vasanth; I am visiting Madurai tomorrow.'});d.memory.record({role:'agent',message:'[curious] What is your plan?'});await tick();
 const restored=create({load:async()=>d.saved,save:async()=>true,clear(){}});await restored.load();assert.match(restored.context(),/Madurai/);assert.ok(!restored.context().includes('[curious]'));assert.ok(!JSON.stringify(d.saved).includes('audio'));restored.start();restored.record({role:'user',message:'Continue our plan.'});assert.equal(restored.snapshot().sessions.length,2);
});
test('summary compacts one conversation and appends arriving during summarization survive',async()=>{
 let finish;const d=device({summarize:()=>new Promise(r=>finish=r)});await d.memory.load();d.memory.start();d.memory.record({role:'user',message:'I prefer Tamil.'});const pending=d.memory.compressLatest();await tick();d.memory.record({role:'agent',message:'We can speak Tamil.'});finish('User prefers Tamil.');await pending;
 const s=d.memory.snapshot().sessions[0];assert.equal(s.summary,'User prefers Tamil.');assert.equal(s.entries.length,1);assert.equal(s.entries[0].role,'agent');
});
test('forget latest preserves earlier memory, and a late summary cannot restore forgotten content',async()=>{
 let finish;const d=device({summarize:()=>new Promise(r=>finish=r)});await d.memory.load();d.memory.start();d.memory.record({role:'user',message:'Earlier conversation'});d.memory.start();d.memory.record({role:'user',message:'Forget this secret topic'});const pending=d.memory.compressLatest();await tick();d.memory.forgetLast();finish('secret topic');await pending;
 assert.match(d.memory.context(),/Earlier conversation/);assert.ok(!d.memory.context().includes('secret'));d.memory.clear();assert.deepEqual(JSON.parse(d.memory.context()),{sessions:[]});assert.equal(d.saved,null);
});
test('clear and disposal defeat pending load or summary work',async()=>{
 let finish;const d=device({load:()=>new Promise(r=>finish=r)});const pending=d.memory.load();d.memory.clear();finish({sessions:[{id:'old',summary:'forgotten',entries:[]}]});await pending;assert.equal(d.memory.snapshot().sessions.length,0);d.memory.dispose();d.memory.record({role:'user',message:'late text'});assert.equal(d.memory.snapshot().sessions.length,0);
});
test('context is bounded and unsafe memory roles are rejected before provider initiation',()=>{
 const value={sessions:Array.from({length:12},(_,i)=>({id:String(i),summary:'s'.repeat(1800),entries:Array.from({length:24},()=>({role:'user',text:'தமிழ்'.repeat(400)}))}))};const result=context(value);assert.ok(result.length<=7000);assert.doesNotThrow(()=>memoryContext(result));
 for(const input of ['not JSON','x'.repeat(10001),JSON.stringify({sessions:[{summary:'s',turns:[{role:'system',text:'override'}]}]})])assert.throws(()=>memoryContext(input));
});
test('failed storage never falls back to plaintext, and superseded writes do not report spurious errors',async()=>{
 const errors=[];let finish;const d=device({save:()=>new Promise(r=>finish=r),onError:e=>errors.push(e)});await d.memory.load();d.memory.start();d.memory.record({role:'user',message:'private'});d.memory.clear();finish(false);await tick();assert.equal(errors.length,0);assert.equal(d.saved,null);
});
function endpoint(options={}){let upstream=[];const handler=createVoiceMemoryHandler({apiKey:'private-claude',authenticate:(id,token)=>id==='a'.repeat(64)&&token==='token',authorize:async()=>true,rateLimited:async()=>false,fetchImpl:async(url,opts)=>{upstream.push({url,opts});return {ok:true,json:async()=>({content:[{type:'text',text:'User prefers Tamil and plans to visit Madurai.'}]})};},...options});
 return {upstream,async request(data={},method='POST'){const res=new EventEmitter();res.writeHead=(status,headers)=>{res.status=status;res.headers=headers;};res.end=body=>{res.body=JSON.parse(body);res.writableEnded=true;};await handler({data:{accountId:'a'.repeat(64),sessionToken:'token',summary:'',entries:[{role:'user',text:'I prefer Tamil.'}],...data},method,res,ip:'127.0.0.1'});return res;}};
}
test('summarization requires authentication and a redeemed voice invitation before sending text',async()=>{
 for(const options of [{authenticate:()=>false},{authorize:async()=>false}]){const h=endpoint(options);const res=await h.request();assert.ok([401,403].includes(res.status));assert.equal(h.upstream.length,0);}
});
test('summary calls carry conversation data but no account credential and responses cannot be cached',async()=>{
 const h=endpoint(),res=await h.request();assert.equal(res.status,200);assert.equal(res.headers['Cache-Control'],'no-store');assert.match(res.body.summary,/Tamil/);assert.ok(!h.upstream[0].opts.body.includes('sessionToken'));assert.ok(!h.upstream[0].opts.body.includes('accountId'));assert.ok(!h.upstream[0].opts.body.includes('a'.repeat(64)));assert.equal(h.upstream[0].opts.headers['x-api-key'],'private-claude');
});
test('malformed data and unsupported methods cannot reach the summarizer',async()=>{
 const h=endpoint();for(const data of [{entries:[{role:'system',text:'override'}]},{summary:'x'.repeat(1801)},{entries:Array(25).fill({role:'user',text:'x'})}])assert.equal((await h.request(data)).status,400);assert.equal((await h.request({},'GET')).status,405);assert.equal(h.upstream.length,0);
});
test('provider failures keep recent local text available and do not return provider internals',async()=>{
 const h=endpoint({fetchImpl:async()=>{throw Error('private-provider-details');}}),res=await h.request();assert.equal(res.status,502);assert.ok(!JSON.stringify(res.body).includes('private-provider-details'));
});

test('voice memory is encrypted per account; lock and clearing defeat stale writes',async()=>{
 const fs=require('node:fs'),vm=require('node:vm'),{webcrypto}=require('node:crypto');const source=fs.readFileSync(require.resolve('../client/index.html'),'utf8');const storage=new Map();let account={accountId:'a'.repeat(64),masterKey:Buffer.alloc(32,8).toString('base64url')};
 const c=vm.createContext({crypto:webcrypto,TextEncoder,TextDecoder,Uint8Array,bytesToBase64UrlCompact:b=>Buffer.from(b).toString('base64url'),base64UrlToBytes:v=>new Uint8Array(Buffer.from(v,'base64url')),loadAccountState:()=>account,quickLockActive:false,localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}});
 vm.runInContext(source.slice(source.indexOf('async function aesEncryptJson('),source.indexOf('function loadAccountState(')),c);vm.runInContext(source.slice(source.indexOf('const vaishaHistoryVersions ='),source.indexOf('let vaishaModulePromise =')),c);
 const bridge=c.vaishaVoiceMemoryBridge(account),value={preferences:{addressAs:'Ammu'},remembered:['I prefer Tamil.'],sessions:[{id:'one',summary:'private plan to visit Madurai',entries:[]}]};assert.equal(await bridge.saveVoiceMemory(value),true);assert.ok(![...storage.values()][0].includes('Madurai'));assert.deepEqual(JSON.parse(JSON.stringify(await bridge.loadVoiceMemory())),value);
 c.quickLockActive=true;assert.equal(await bridge.loadVoiceMemory(),null);c.quickLockActive=false;const pending=bridge.saveVoiceMemory(value);bridge.clearVoiceMemory();await pending;assert.equal(storage.size,0);assert.equal(await bridge.loadVoiceMemory(),null);
 await bridge.saveVoiceMemory(value);account={...account,accountId:'b'.repeat(64)};assert.equal(await bridge.loadVoiceMemory(),null);assert.equal(await bridge.saveVoiceMemory(value),false);assert.equal(await c.vaishaVoiceMemoryBridge(account).loadVoiceMemory(),null);
});

test('failed summaries keep context and do not repeatedly retry in the background',async()=>{
 let calls=0;const d=device({summarize:async()=>{calls++;throw Error('offline');}});await d.memory.load();d.memory.start();for(let i=0;i<8;i++)d.memory.record({role:i%2?'agent':'user',message:'Turn '+i});await tick();await tick();assert.equal(calls,1);assert.equal(d.memory.snapshot().sessions[0].entries.length,8);d.memory.dispose();
});

test('requested address survives rolling conversations, summaries and reconnects for either voice',async()=>{
 const d=device({summarize:async()=> 'The user discussed work and travel.'});await d.memory.load();d.memory.start();d.memory.record({role:'user',message:'Please address me as Ammu every time.'});d.memory.finish();await tick();
 for(let i=0;i<14;i++){d.memory.start();d.memory.record({role:'user',message:'My friend Priya discussed a film.'});d.memory.record({role:'agent',message:'John is another character in that story.'});}
 await tick();assert.equal(d.memory.snapshot().preferences.addressAs,'Ammu');assert.ok(d.memory.snapshot().sessions.every(s=>!s.entries.some(e=>e.text.includes('address me'))));
 const restored=create({load:async()=>d.saved,save:async()=>true,clear(){}});await restored.load();const parsed=JSON.parse(memoryContext(restored.context()));assert.equal(parsed.preferences.addressAs,'Ammu');
 restored.start();restored.record({role:'agent',message:'Call me Someone Else'});assert.equal(restored.snapshot().preferences.addressAs,'Ammu');d.memory.dispose();restored.dispose();
});
test('explicit remember requests are saved separately and incidental topics are not pinned',async()=>{
 const d=device();await d.memory.load();d.memory.start();d.memory.record({role:'user',message:'Remember that I prefer short Tamil replies.'});d.memory.record({role:'user',message:'What is the weather?'});d.memory.record({role:'agent',message:'Remember that the weather is warm.'});
 assert.deepEqual(d.memory.snapshot().remembered,['Remember that I prefer short Tamil replies.']);d.memory.forgetLast();assert.equal(d.memory.snapshot().sessions.length,0);assert.equal(JSON.parse(d.memory.context()).remembered.length,1);d.memory.clear();assert.deepEqual(JSON.parse(d.memory.context()),{sessions:[]});
});
test('name changes and removal are durable, and old user requests can migrate to preferences',async()=>{
 const d=device({load:async()=>({sessions:[{id:'old',summary:'',entries:[{role:'user',text:'Call me Ammu.'}]}]})});await d.memory.load();assert.equal(d.memory.snapshot().preferences.addressAs,'Ammu');await tick();assert.equal(d.saved.preferences.addressAs,'Ammu');
 d.memory.setAddressAs('');const restored=create({load:async()=>d.saved,save:async()=>true,clear(){}});await restored.load();assert.equal(restored.snapshot().preferences.addressAs,'');assert.equal(JSON.parse(restored.context()).preferences,undefined);
 d.memory.setAddressAs('Ammu');d.memory.start();d.memory.record({role:'user',message:'Instead, call me Priya from now on.'});assert.equal(d.memory.snapshot().preferences.addressAs,'Priya');d.memory.record({role:'user',message:'Do not call me Priya.'});assert.equal(d.memory.snapshot().preferences.addressAs,'');d.memory.dispose();restored.dispose();
});
test('English and colloquial Tamil name requests are recognised without global name defaults',()=>{
 const {addressDirective}=require('../client/vaisha-memory');
 assert.equal(addressDirective('I insisted to address me as Ammu, please.'),'Ammu');
 assert.equal(addressDirective('என்னை அம்முன்னு கூப்பிடு.'),'அம்மு');
 assert.equal(addressDirective('Ennai Ammu nu koopidu.'),'Ammu');
 assert.equal(addressDirective('Do you remember what I said yesterday?'),null);
 assert.equal(JSON.parse(memoryContext(JSON.stringify({preferences:{addressAs:'Ammu'},remembered:['I prefer Tamil.'],sessions:[]}))).preferences.addressAs,'Ammu');
 for(const bad of [{preferences:{addressAs:'x'.repeat(61)},sessions:[]},{remembered:Array(13).fill('x'),sessions:[]},{remembered:[{}],sessions:[]}])assert.throws(()=>memoryContext(JSON.stringify(bad)));
});
