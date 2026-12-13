'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {EventEmitter}=require('node:events');
const {guardedSocketTask,serializedSocketTask}=require('./socket-task');

// Run the actual server connection handler with a callee that immediately
// flushes two encrypted negotiation frames when its native ready frame arrives.
// A cold shared-state read must not leave a ready socket without a receiver.
async function exercise(source, { delayFirstSignal = false } = {}) {
 const begin=source.indexOf("wss.on('connection', (ws) => {");
 const end=source.indexOf("// Railway's proxy",begin);
 assert.ok(begin>=0&&end>begin);
 const token='caller-token',peerToken='peer-token';
 const room={members:new Map([[token,{}],[peerToken,{}]])};
 const wss=new EventEmitter(),ws=new EventEmitter(),relayed=[],controls=[];
 Object.assign(ws,{OPEN:1,readyState:1,close(){this.readyState=3;},send(raw){
   const data=JSON.parse(raw);controls.push(data.type);
   if(data.type==='ready') {
     this.emit('message',JSON.stringify({type:'offer',sessionId:'session',envelope:'ciphertext-offer'}));
     this.emit('message',JSON.stringify({type:'ice-candidate',sessionId:'session',envelope:'ciphertext-ice'}));
   }
 }});
 let rateChecks=0;
 const c={wss,guardedSocketTask,serializedSocketTask,console:{log(){},error(){}},
   setTimeout,clearTimeout,JSON,Date,Map,Set,
   ensureConversationLoaded:async()=>room,
   safetyStore:{isRevokedRoomMember:async()=>false},
   conversationTokenHash:x=>x,opaqueRouteId:x=>x,
   signalingSockets:new Map(),nativeCallSignalingSockets:new Map(),signalingSocketsByRoute:new Map(),nativeCallSignalingSocketsByRoute:new Map(),
   realtimeCoordinator:{registerSocket:async()=>{},getCallState:async()=>{await new Promise(r=>setImmediate(r));return null;}},
   activeCallTerminalFor:()=>null,sendCallTerminalControl(){},logCode:()=> 'test-room',
   SIGNAL_TYPE_ALLOWLIST:new Set(['offer','ice-candidate']),rateLimited:async()=>{
     if(delayFirstSignal && ++rateChecks===1)await new Promise(r=>setImmediate(r));
     return false;
   },
   sameConversationToken:(a,b)=>a===b,deliverSignalToMember:async(t,data)=>{relayed.push(data.type);return true;},
 };
 vm.runInNewContext(source.slice(begin,end),c);
 wss.emit('connection',ws);
 ws.emit('message',JSON.stringify({type:'auth',code:'test-room',token,nativeCall:true}));
 for(let i=0;i<8;i++)await new Promise(r=>setImmediate(r));
 return {relayed,controls};
}

test('native ready is sent only after queued SDP and ICE can be received',async()=>{
 const source=fs.readFileSync(require.resolve('./index.js'),'utf8');
 const result=await exercise(source);
 assert.deepEqual(result.controls,['ready']);
 assert.deepEqual(result.relayed,['offer','ice-candidate']);
});

test('slow call authorization cannot relay ICE ahead of the preceding encrypted offer',async()=>{
 const source=fs.readFileSync(require.resolve('./index.js'),'utf8');
 const result=await exercise(source,{delayFirstSignal:true});
 assert.deepEqual(result.relayed,['offer','ice-candidate']);
});

module.exports={exercise};
