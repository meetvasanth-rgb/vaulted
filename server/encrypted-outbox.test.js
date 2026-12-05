const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
const outbox = source.slice(source.indexOf('const TEXT_OUTBOX_PREFIX'),source.indexOf('// ── SEND MESSAGE ─'));
function harness({storage=new Map(),send=async()=>({ok:true,seq:5}),quota=false}={}) {
  const requests=[],timers=[],ticks=new Map(),cached=[];
  const room={code:'r',token:'sender',sharedKey:{},lastKnownPeerPubKey:'peer-key',messages:[],seenMsgIds:new Set()};
  const context=vm.createContext({Map,Set,JSON,Error,Number,Math,Date,Promise,AbortController,ENCRYPTED_ATTACHMENT_PREFIX:'obj:v1:',
    localStorage:{getItem:k=>storage.get(k)||null,setItem(k,v){if(quota)throw new Error('Quota');storage.set(k,v);},removeItem:k=>storage.delete(k)},
    loadAccountState:()=>({accountId:'account'}),rooms:new Map([['r',room]]),cacheRecordErased:()=>false,
    formatMsgTime:()=> '12:00',processIncomingContent:async(_,content,name,time,id,ts)=>({id,ts,kind:'text',isMe:false,content:'decrypted locally'}),
    api:async(path,payload)=>{requests.push(payload);return send(payload);},
    document:{getElementById:id=>ticks.get(id)||null,addEventListener(){}},window:{addEventListener(){}},
    secureNativeCachedRecords:new WeakSet(),secureNativeStoreMessage:(_,rec)=>cached.push({...rec}),
    renderChatBody(){},queueAttachmentLoad(){},isRoomVisible:()=>true,recordActivationEvent(){},scheduleReadReceiptCatchup(){},handleReadReceipts(){},
    getActiveRoom:()=>room,
    setTimeout(fn,ms){const timer={fn,ms};timers.push(timer);return timer;},clearTimeout(){},
  });
  vm.runInContext(outbox,context);
  return {context,room,storage,requests,timers,cached,ticks};
}
test('a failed send stays encrypted on disk and retries after restart using the same message ID',async()=>{
  let accepted=false;
  const first=harness({send:async()=>{accepted=true;throw new Error('Response lost');}});
  first.context.queueEncryptedSend(first.room,'m1','v2:ciphertext',100);
  await first.context.flushRoomOutbox(first.room);
  assert.equal(accepted,true);assert.equal(first.room.messages[0].sendState,'queued');
  assert.equal(first.context.readTextOutbox().length,1);
  assert.ok(![...first.storage.values()].join('').includes('decrypted locally'));
  const restored=harness({storage:first.storage,send:async data=>({ok:true,seq:5,duplicate:true})});
  await restored.context.flushRoomOutbox(restored.room);
  assert.equal(restored.requests[0].msgId,'m1');assert.equal(restored.requests[0].content,'v2:ciphertext');
  assert.equal(restored.room.messages.length,1);assert.equal(restored.room.messages[0].isMe,true);
  assert.equal(restored.room.messages[0].sendState,'sent');assert.equal(restored.context.readTextOutbox().length,0);
});
test('unacknowledged sends hold later messages in order and concurrent flushes never duplicate a request',async()=>{
  let reject;
  const h=harness({send:()=>new Promise((_,fail)=>reject=fail)});
  h.context.queueEncryptedSend(h.room,'one','v2:first',100);h.context.queueEncryptedSend(h.room,'two','v2:second',200);
  const job=h.context.flushRoomOutbox(h.room);await new Promise(resolve=>setImmediate(resolve));
  const concurrent=h.context.flushRoomOutbox(h.room);assert.equal(job,concurrent);assert.equal(h.requests.length,1);
  reject(new Error('Offline'));await job;
  assert.equal(h.context.readTextOutbox().length,2);assert.equal(h.requests[0].msgId,'one');
  assert.ok(h.timers.some(timer=>timer.ms===1000));
});
test('uploaded attachment can be acknowledged after restart without downloading it first',async()=>{
  const h=harness();h.context.queueEncryptedSend(h.room,'photo','obj:v1:object',100,{attachmentId:'object',viewOnce:true});
  await h.context.flushRoomOutbox(h.room);
  assert.equal(h.requests[0].attachmentId,'object');assert.equal(h.requests[0].viewOnce,true);
  assert.equal(h.context.readTextOutbox().length,0);assert.equal(h.room.messages[0].isMe,true);
});
test('quota failure rejects enqueue and plaintext is never accepted into the outbox',()=>{
  const h=harness({quota:true});assert.throws(()=>h.context.queueEncryptedSend(h.room,'one','v2:encrypted',100),/Quota/);
  assert.equal(h.storage.size,0);
  const normal=harness();assert.throws(()=>normal.context.queueEncryptedSend(normal.room,'one','private text',100),/Encrypted/);
});
test('deleted pending messages cannot be replayed and changed peer keys pause sending',async()=>{
  const h=harness();h.context.queueEncryptedSend(h.room,'one','v2:encrypted',100);h.context.cacheRecordErased=()=>true;
  await h.context.flushRoomOutbox(h.room);assert.equal(h.requests.length,0);assert.equal(h.context.readTextOutbox().length,0);
  const changed=harness();changed.context.queueEncryptedSend(changed.room,'two','v2:encrypted',100);changed.room.lastKnownPeerPubKey='changed';
  await changed.context.flushRoomOutbox(changed.room);assert.equal(changed.requests.length,0);assert.equal(changed.context.readTextOutbox().length,1);
});
test('composer queues encrypted content before clearing and receipts do not pretend queued messages are sent',()=>{
  const send=source.slice(source.indexOf('async function sendMsg()'),source.indexOf('// ── EMOJI SCREEN EFFECT'));
  assert.ok(send.indexOf('queueEncryptedSend(')<send.indexOf("input.value = ''"));
  assert.doesNotMatch(send,/api\('\/api\/send'/);
  assert.match(source,/rec.sendState === 'queued' \? '◷' : '✓'/);
  assert.doesNotMatch(source,/!response\?\.seq \|\| response.duplicate/);
});
test('server checks an already accepted attachment ID before pending-upload validation',()=>{
  const server=fs.readFileSync(path.join(__dirname,'index.js'),'utf8');
  const start=server.indexOf('const clientMsgId =');
  assert.ok(server.indexOf('const existingMessage =',start)<server.indexOf('postgresStore.pendingAttachment(',start));
  assert.match(server,/!messageFromToken\(existingMessage, d.token\) && !msgId.startsWith\('call-event-'\)/);
});
test('late history snapshots cannot erase a confirmed delivery or read timestamp',async()=>{
  const rows=new Map([['r:one',{code:'r',id:'one',seq:1,msg:{id:'one',seq:1,deliveredAt:10,readAt:20}}]]);
  const context=vm.createContext({Promise,Array,cacheRecordErased:()=>false,historyEnvelope:m=>({...m}),
    historyTransaction:async(mode,action)=>{
      action({get:([code,id])=>{
        const request={result:rows.get(code+':'+id)};
        queueMicrotask(()=>request.onsuccess());return request;
      },put:row=>rows.set(row.code+':'+row.id,row)});
      await new Promise(resolve=>setImmediate(resolve));return true;
    }});
  const start=source.indexOf('function historyStorePut(');
  vm.runInContext(source.slice(start,source.indexOf('\n}\n',start)+2),context);
  await context.historyStorePut('r',[{id:'one',seq:1,deliveredAt:null,readAt:null}]);
  assert.equal(rows.get('r:one').msg.readAt,20);assert.equal(rows.get('r:one').msg.deliveredAt,10);
});
test('attachment timeouts keep retrying with backoff rather than exhausting a lifetime retry count',()=>{
  const queued=[];
  const context=vm.createContext({Date,ATTACHMENT_TRANSIENT_REASONS:new Set(['timeout','network']),queueAttachmentLoad:(_,id)=>queued.push(id)});
  const start=source.indexOf('function retryTransientAttachments(');
  vm.runInContext(source.slice(start,source.indexOf('\n}\n',start)+2),context);
  const room={messages:[{id:'old-timeout',kind:'attachment-unavailable',unavailableReason:'timeout',autoRetries:8},
    {id:'backoff',kind:'attachment-unavailable',unavailableReason:'network',retryAfter:Date.now()+60000},
    {id:'deleted',kind:'attachment-unavailable',unavailableReason:'gone'}]};
  context.retryTransientAttachments(room);assert.deepEqual(queued,['old-timeout']);
});
test('deleting a message during asynchronous outbox restoration cannot resurrect or transmit it',async()=>{
  let complete, erased=false;
  const h=harness();h.context.processIncomingContent=()=>new Promise(resolve=>complete=resolve);
  h.context.cacheRecordErased=()=>erased;
  h.context.queueEncryptedSend(h.room,'delete-during-restore','v2:encrypted',100);
  const job=h.context.flushRoomOutbox(h.room);
  h.context.removeQueuedSend(h.room.code,'delete-during-restore');erased=true;
  complete({id:'delete-during-restore',kind:'text',content:'local only'});
  await job;assert.equal(h.requests.length,0);assert.equal(h.room.messages.length,0);
});
