const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
function extract(name){const start=source.indexOf(`function ${name}(`);return source.slice(start,source.indexOf('\n}\n',start)+2);}
test('foreground delivery only acknowledges incoming envelopes and retries a lost acknowledgement',async()=>{
  const room={code:'r',token:'me'};let fail=true;const sent=[];
  const context=vm.createContext({Set,Math,AbortController,rooms:new Map([['r',room]]),
    api:async(_,data)=>{sent.push(data);if(fail)throw new Error('Offline');return {ok:true};},setTimeout:()=>1,clearTimeout(){}});
  const start=source.indexOf('function queueReceivedDeliveryAcks('),end=source.indexOf('const READ_ACK_RETRY_DELAYS',start);
  vm.runInContext(source.slice(start,end),context);
  context.queueReceivedDeliveryAcks(room,[{id:'incoming',from:'peer',type:'message'},
    {id:'own',from:'me',type:'message'},{id:'already',from:'peer',type:'message',deliveredAt:10}]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(Array.from(room.pendingDeliveryAckIds),['incoming']);
  fail=false;await context.sendPendingDeliveryAcks(room);
  assert.equal(room.pendingDeliveryAckIds.size,0);assert.deepEqual(Array.from(sent[1].msgIds),['incoming']);
});
test('unavailable attachments neither acknowledge a read nor start their disappearing timer',()=>{
  const started=[],sent=[];
  const room={messages:[{id:'file',kind:'attachment-unavailable',deleteTimerSeconds:1800}],lastSeq:2,pendingReadAckIds:new Set()};
  const context=vm.createContext({Set,Math,Number,persistRoomSeq(){},startReceiveDeleteTimer:(_,id)=>started.push(id),sendPendingReadAcks:r=>sent.push([...r.pendingReadAckIds])});
  vm.runInContext(extract('readyReadConfirmationIds')+'\n'+extract('confirmRead'),context);
  context.confirmRead(room,['file']);assert.equal(started.length,0);assert.equal(sent.length,0);
  room.messages[0].kind='attachment-loading';context.confirmRead(room,['file']);assert.equal(started.length,0);
  room.messages[0].kind='file';context.confirmRead(room,['file']);assert.deepEqual(started,['file']);assert.deepEqual(sent,[['file']]);
});
function apiContext(fetch) {
  const acknowledgements=[],timers=[],cleared=[];
  const context=vm.createContext({AbortController,TextDecoder,JSON,Map,Error,
    rooms:new Map([['r',{code:'r'}]]),fetch,
    setTimeout:fn=>{const timer={fn};timers.push(timer);return timer;},clearTimeout:t=>cleared.push(t),
    queueReceivedDeliveryAcks:(room,messages)=>acknowledgements.push(messages),historyStoreSent(){},
  });
  vm.runInContext(source.slice(source.indexOf('async function api(path,'),source.indexOf('const ENCRYPTED_ATTACHMENT_PREFIX')),context);
  return {context,acknowledgements,timers,cleared};
}
test('poll delivery waits for a complete response and slow progress refreshes its stall timeout',async()=>{
  let finish,request,reads=0,released=false;
  const parts=['{"messages":[{"id":"arrived",','"type":"message","from":"peer"}]}'];
  const h=apiContext(async(_,opts)=>{
    request=JSON.parse(opts.body);
    return {ok:true,status:200,body:{getReader:()=>({
      read:async()=>{
        if(reads<2)return {done:false,value:new TextEncoder().encode(parts[reads++])};
        return new Promise(resolve=>finish=()=>resolve({done:true}));
      },releaseLock:()=>released=true,
    })}};
  });
  const job=h.context.api('/api/poll',{code:'r'});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(request.explicitDeliveryAck,true);assert.equal(h.acknowledgements.length,0);
  assert.ok(h.timers.length>=3,'each progressing chunk refreshes the timeout');
  finish();await job;assert.equal(h.acknowledgements.length,1);assert.equal(released,true);
  assert.ok(h.cleared.includes(h.timers.at(-1)));
});
test('an interrupted poll body cannot emit a delivery acknowledgement',async()=>{
  let started;
  const h=apiContext(async(_,opts)=>({ok:true,status:200,body:{getReader:()=>({
    read:()=>new Promise((resolve,reject)=>{started=true;opts.signal.addEventListener('abort',()=>reject(new Error('Stalled body')));}),
    releaseLock(){},
  })}}));
  const job=h.context.api('/api/poll',{code:'r'});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(started,true);h.timers.at(-1).fn();await assert.rejects(job,/Stalled body/);
  assert.equal(h.acknowledgements.length,0);
});
