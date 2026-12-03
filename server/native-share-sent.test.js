const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../client/index.html'), 'utf8');
function harness() {
  let receive, complete, decrypts = 0;
  const cached = [], acks = [], draws = [];
  const room = {token:'sender', myName:'Me', messages:[], seenMsgIds:new Set(), lastSeq:0};
  const context = {
    Set, Date, Number, console, rooms:new Map([['room',room]]), ENCRYPTED_ATTACHMENT_PREFIX:'obj:v1:',
    window:{addEventListener:(_,fn)=>receive=fn, webkit:{messageHandlers:{vaultlixCall:{postMessage:m=>acks.push(m)}}}},
    processIncomingContent:()=>{decrypts++;return new Promise(resolve=>complete=resolve);},
    historyStorePut:()=>{}, formatMsgTime:()=> '19:51',
    secureNativeStoreMessage:(_,rec)=>cached.push({...rec}), isRoomVisible:()=>true,
    renderChatBody:()=>draws.push('body'), renderMessageRecord:(_,rec)=>draws.push(rec),
    persistRoomSeq:()=>{},renderVaultList:()=>{},
  };
  vm.runInNewContext(source.slice(source.indexOf('const nativeShareSentImports'),source.indexOf('const ROOMS_INDEX_KEY')), context);
  const send=()=>receive({detail:{messages:[{code:'room',msgId:'pdf',content:'obj:v1:file',seq:7,sentAt:100}]}});
  return {room,send,cached,acks,draws,resolve:r=>complete(r),decrypts:()=>decrypts};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('native shared PDF is persisted and rendered once as an outgoing message', async()=>{
  const h=harness(); h.send();h.send(); assert.equal(h.decrypts(),1);
  h.resolve({id:'pdf',kind:'file',isMe:false});await flush();
  assert.equal(h.room.messages.length,1);assert.equal(h.room.messages[0].isMe,true);
  assert.equal(h.room.messages[0].serverSeq,7);assert.equal(h.cached[0].isMe,true);
  h.send();await flush();assert.equal(h.room.messages.length,1);assert.equal(h.decrypts(),1);
});
test('history arriving during the native handoff cannot add an incoming duplicate or downgrade receipts',async()=>{
  const h=harness();h.send();const existing={id:'pdf',kind:'file',isMe:true,receiptState:'delivered'};
  h.room.messages.push(existing);h.room.seenMsgIds.add('pdf');
  h.resolve({id:'pdf',kind:'file',isMe:false,receiptState:null});await flush();
  assert.equal(h.room.messages.length,1);assert.equal(existing.isMe,true);
  assert.equal(existing.receiptState,'delivered');assert.equal(h.acks.length,1);
});
test('a handoff repairs an incorrect cached direction and can retry pending decryption',async()=>{
  const h=harness();h.send();h.resolve({pending:true});await flush();
  assert.equal(h.acks.length,0);h.send();assert.equal(h.decrypts(),2);
  h.resolve({id:'pdf',kind:'file',isMe:false});await flush();
  h.room.messages[0].isMe=false;h.send();await flush();
  assert.equal(h.room.messages[0].isMe,true);assert.equal(h.room.messages.length,1);
});
