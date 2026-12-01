'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const server=fs.readFileSync('server/index.js','utf8'),client=fs.readFileSync('client/index.html','utf8');
function fn(source,name){const start=source.search(new RegExp('(?:async )?function '+name+'\\('));assert.ok(start>=0,name);const tail=source.slice(start);const end=tail.slice(1).search(/\n(?:async )?function /);return end<0?tail:tail.slice(0,end+1);}

test('iOS registers delivery transport even when alert permission was denied or deferred',async()=>{
 for(const permission of ['denied','prompt','granted']){
  let registered=0,accountBinds=0;
  const ctx=vm.createContext({nativePushRefreshPromise:null,nativePushToken:'device-token',nativePushPermission:'prompt',nativePushPlugin:()=>({checkPermissions:async()=>({receive:permission}),register:async()=>{registered++}}),ensureNativePushListeners:async()=>{},applyNativePushStatus(){},document:{getElementById:()=>null},registerNativeTokenForAccount:async()=>{accountBinds++}});
  vm.runInContext(fn(client,'refreshNativePushPermission'),ctx);
  await Promise.all([ctx.refreshNativePushPermission(),ctx.refreshNativePushPermission()]);
  assert.equal(registered,1,permission+' transport registered once across concurrent room restores');assert.equal(accountBinds,1);assert.equal(ctx.nativePushPermission,permission);
 }
});

test('room/account registration transmits disabled alerts independently of the APNs token',async()=>{
 const calls=[];
 const ctx=vm.createContext({nativePlatform:()=> 'ios',nativePushToken:'apns',nativePushPermission:'denied',nativeVoipRegistration:{environment:'production'},loadAccountState:()=>({accountId:'me',sessionToken:'session'}),accountDeviceId:()=> 'device',selectedMessageTone:()=> 'glow',nativeAnnouncementPushVersion:()=>0,api:async(path,data)=>{calls.push({path,data});return{ok:true}}});
 vm.runInContext(fn(client,'registerNativeTokenForRoom')+'\n'+fn(client,'registerNativeTokenForAccount'),ctx);
 await ctx.registerNativeTokenForRoom({code:'room',token:'recipient'});await ctx.registerNativeTokenForAccount();
 assert.equal(calls.length,2);for(const {data} of calls){assert.equal(data.deviceToken,'apns');assert.equal(data.alertsEnabled,false)}
});

async function apns(parsed,enabled){let headers,body;const ctx=vm.createContext({APNS_CONFIGURED:true,APNS_HOST:'https://api.push.apple.com',APNS_BUNDLE_ID:'com.vaultlix.app',getApnsJwt:()=> 'test',messageToneForPush:()=> 'glow',Buffer,console,http2:{connect:()=>({on(){},setTimeout(){},close(){},request(h){headers=h;const req={on(event,cb){if(event==='response')cb({':status':200});if(event==='end')setImmediate(cb);return req},end(b){body=JSON.parse(b)}};return req}})}});vm.runInContext(fn(server,'sendApnsNotification'),ctx);const ok=await ctx.sendApnsNotification({apnsToken:'test',apnsAlertsEnabled:enabled},JSON.stringify(parsed),86400);return{ok,headers,body};}
test('disabled iOS alerts use a true silent background message with the real delivery envelope',async()=>{const r=await apns({code:'room',msgId:'msg',encryptedMessage:'ciphertext'},false);assert.equal(r.ok,true);assert.deepEqual(r.body.aps,{'content-available':1});assert.equal(r.headers['apns-push-type'],'background');assert.equal(r.headers['apns-priority'],'5');assert.equal(r.body.msgId,'msg');assert.equal(r.body.encryptedMessage,'ciphertext')});
test('normal authorised alerts retain the extension and background acknowledgement paths',async()=>{const r=await apns({code:'room',msgId:'msg'},true);assert.equal(r.headers['apns-push-type'],'alert');assert.equal(r.headers['apns-priority'],'10');assert.equal(r.body.aps['mutable-content'],1);assert.equal(r.body.aps['content-available'],1);assert.ok(r.body.aps.alert)});
test('disabled alerts do not turn announcements into unwanted background notifications',async()=>{const r=await apns({announcement:true,title:'Update'},false);assert.equal(r.ok,false);assert.equal(r.body,undefined)});

function pollHarness(){const messages=[{id:'last-night',seq:1,type:'message',from:'sender',ts:1},{id:'this-morning',seq:2,type:'message',from:'sender',ts:2}];const room={members:new Map([['sender',{name:'Sender'}],['recipient',{name:'Recipient'}]]),msgs:messages};const written=[];const ctx=vm.createContext({Date,Math,Number,parseInt,room,postgresEnabled:true,ensureConversationLoaded:async()=>room,pendingReceiptIdSet:()=>new Set(),hydrateRoomMessagesFromPostgres:async()=>{},realtimeCoordinator:{isPresentByRoute:async()=>false},sameConversationToken:(a,b)=>a===b,conversationTokenRoute:t=>t,messageFromToken:(m,t)=>m.from===t,messageDeleteTimer:()=>300,reactionsForViewer:()=>null,postgresStore:{markMessagesDelivered:async(_,ids)=>{written.push(...ids)}},publishInboxRoom(){},resErr:(_,error,status)=>({error,status}),res200:(_,data)=>data});const start=server.indexOf("  if (path==='/api/poll' && method==='POST')");const end=server.indexOf('  // POST /api/history',start);vm.runInContext(`async function poll(token){const path='/api/poll',method='POST',d={code:'room',token,lastSeq:0,lastReceiptSeq:0,lastReadReceiptSeq:0},res={};${server.slice(start,end)}}`,ctx);return{ctx,messages,written};}
test('opening a conversation fetches pending ciphertext and acknowledges delivery without any push registration',async()=>{const h=pollHarness();const result=await h.ctx.poll('recipient');assert.equal(result.messages.length,2);assert.deepEqual(h.written,['last-night','this-morning']);assert.ok(h.messages.every(m=>m.deliveredAt&&!m.readAt));const sender=await h.ctx.poll('sender');assert.equal(sender.readReceipts.length,2);assert.ok(sender.readReceipts.every(r=>r.deliveredAt&&!r.readAt))});
test('sender refresh does not manufacture delivery before the recipient receives messages',async()=>{const h=pollHarness();const result=await h.ctx.poll('sender');assert.equal(result.readReceipts.length,0);assert.equal(h.written.length,0);assert.ok(h.messages.every(m=>!m.deliveredAt))});

test('disabled alert preference survives durable member storage and rehydration',async()=>{
 const {PostgresStore}=require('./postgres');let stored;
 const pool={query:async(sql,args)=>{if(sql.includes('INSERT INTO conversation_members')){stored=JSON.parse(args[5]);return{rows:[]}}if(sql.includes('SELECT * FROM conversations'))return{rows:[{created_at:1,last_activity:1,next_message_sequence:1}]};if(sql.includes('SELECT * FROM conversation_members'))return{rows:[{token_hash:'a'.repeat(64),member_slot:1,push_state:stored}]};return{rows:[]}}};
 const store=new PostgresStore('',{pool});await store.upsertConversationMember('room',1,'recipient',{apnsToken:'token',apnsAlertsEnabled:false});assert.equal(stored.apnsAlertsEnabled,false);const room=await store.loadConversation('room');assert.equal(room.members[0][1].apnsAlertsEnabled,false);
});
