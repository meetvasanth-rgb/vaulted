'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../client/index.html'), 'utf8');
function fn(name) {
  const start = source.indexOf('function ' + name + '(');
  if (start < 0) return '';
  return (source.slice(start - 6, start) === 'async ' ? 'async ' : '') + source.slice(start, source.indexOf('\n}', start) + 2);
}
function harness() {
  const erased = [], scheduled = [], clock = { now:100000 };
  const c = vm.createContext({
    Date:{now:()=>clock.now}, CALL_HISTORY_DEDUPE_WINDOW_MS:12000,
    activeRoomCode:null, ENCRYPTED_ATTACHMENT_PREFIX:'obj:v1:', INTRO_MAX_CHARS:100,
    setTimeout:(cb,delay)=>{scheduled.push({cb,delay});return scheduled.length;}, clearTimeout(){},
    persistDeleteLedger(){}, persistRoomSeq(){}, renderRoomTabs(){}, renderMessageRecord(){},
    formatMsgTime:()=> '18:17', isRoomVisible:()=>false, persistCallSysMsg(){},
    redactRoomReplies(){}, eraseExpiredMessageCopies:(room,id)=>erased.push(id),
    resolveEncryptedAttachment:async(room,content)=>content, decryptMsg:async(room,content)=>content,
    safeKlipyMediaUrl:()=>false, applyPendingDirectMessageEdit(){}, applyReactionSnapshot(){},
    applyDirectMessageEdit(){}, historyStorePatch(){},
    secureNativeCachedRecords:new WeakSet(), scheduleSecureNativeHistoryCache(){},
  });
  for (const name of ['callHistoryFamily','callHistoryDeletionKey','callHistoryRecordDeleted','isSameCallHistoryRecord',
    'isVisibleConversationRecord','isDuplicateCallHistoryRecord','rememberCallHistoryAlias','callHistoryRecordIds',
    'mergeCallHistoryTimer','mergeCallHistoryRecord','reconcileKnownCallHistoryEnvelope','addCallSysMsg',
    'callEventForViewer','callEventViewerRoleFor','processIncomingContent','startDeleteTimer','startReceiveDeleteTimer',
    'readyReadConfirmationIds','confirmRead','handleReadReceipts','restoreOwnTicks','applyRestoredHistory','removeMessageRecord']) {
    const code=fn(name);if(code)vm.runInContext(code,c);
  }
  const room={code:'room',token:'me',messages:[],deleteTimerSeconds:1800,deleteLedger:new Map(),msgTimers:new Map(),seenMsgIds:new Set(),readConfirmIds:[],pendingReadIds:[],pendingDecrypt:[],lastSeq:0};
  return {c,room,erased,scheduled,clock};
}
function call(id='call-event-1',ts=90000) {return {id,ts,kind:'sys',content:'Encrypted call · 00:19 · 18:17',callEvent:{outcome:'connected',authorRole:'initiator'}};}

test('locally completed calls capture the timer without starting it before read',()=>{
  const {c,room}=harness();c.addCallSysMsg(room,'Encrypted call · 00:19','call-event-1',{outcome:'connected',authorRole:'initiator'});
  assert.equal(room.messages[0].deleteTimerSeconds,1800);assert.equal(room.messages[0].isMe,true);assert.ok(!room.messages[0].deleteAt);
  room.deleteTimerSeconds=0;assert.equal(room.messages[0].deleteTimerSeconds,1800);
});
test('a duplicate received call keeps one card but merges timer/read data and acknowledges its envelope',async()=>{
  const {c,room}=harness();const existing=call();room.messages.push(existing);
  const result=await c.processIncomingContent(room,JSON.stringify({type:'call-event',text:existing.content,callEvent:existing.callEvent}),'Peer','18:17','alias-call',91000,'peer',1800,95000);
  assert.equal(result,null);assert.equal(room.messages.length,1);assert.equal(existing.deleteAt,1895000);assert.deepEqual(room.readConfirmIds,['alias-call']);
});
test('restoring an already-seen call still consumes its authoritative timer and read timestamp',async()=>{
  const {c,room}=harness();const existing=call();room.messages.push(existing);room.seenMsgIds.add(existing.id);
  await c.applyRestoredHistory(room,[{id:existing.id,type:'message',seq:4,from:'peer',content:'ciphertext',ts:90000,deleteTimerSeconds:1800,readAt:95000}],100000);
  assert.equal(existing.deleteAt,1895000);assert.equal(room.lastSeq,4);assert.deepEqual(room.readConfirmIds,[existing.id]);
});
test('an unread duplicate waits for the chat to be read, then starts the canonical card timer',async()=>{
  const {c,room}=harness();const existing=call();room.messages.push(existing);
  await c.processIncomingContent(room,JSON.stringify({type:'call-event',text:existing.content}),'Peer','18:17','alias',91000,'peer',1800,null);
  assert.ok(!existing.deleteAt);c.confirmRead(room,room.readConfirmIds);
  assert.equal(existing.deleteAt,1900000);assert.ok(room.pendingReadAckIds.has('alias'));
});
test('a timer deadline in the future does not hide a call during restore',()=>{
  const {c,room}=harness();const rec=call();room.deleteLedger.set(rec.id,110000);
  assert.equal(c.callHistoryRecordDeleted(room,rec),false);
  room.deleteLedger.set(rec.id,90000);assert.equal(c.callHistoryRecordDeleted(room,rec),true);
});
test('read receipts for a hidden alias expire its visible call record',()=>{
  const {c,room}=harness();const rec=call();rec.callHistoryAliasIds=['alias'];room.messages.push(rec);
  c.handleReadReceipts(room,[{msgId:'alias',readAt:95000,deleteTimerSeconds:1800}]);assert.equal(rec.deleteAt,1895000);
});
test('restoring sender ticks retains each message timer',()=>{
  const {c,room}=harness();const rec=call();rec.isMe=true;room.messages.push(rec);
  c.restoreOwnTicks(room,[{id:rec.id,from:'me',readAt:95000,deleteTimerSeconds:1800}]);assert.equal(rec.deleteAt,1895000);
});
test('call expiry erases all aliases and prevents a native/restore duplicate from returning',()=>{
  const {c,room,erased}=harness();const rec=call();rec.callHistoryAliasIds=['alias'];room.messages.push(rec);
  c.removeMessageRecord(room,rec.id);assert.deepEqual(erased.sort(),['alias',rec.id].sort());assert.equal(room.messages.length,0);
  assert.ok(room.deleteLedger.has('alias'));assert.equal(c.callHistoryRecordDeleted(room,call('late-native',91000)),true);
});
test('call read retries do not extend an existing countdown',async()=>{
  const {c,room}=harness();const rec=call();room.messages.push(rec);
  const payload=JSON.stringify({type:'call-event',text:rec.content});
  await c.processIncomingContent(room,payload,'Peer','18:17','alias',91000,'peer',1800,95000);
  await c.processIncomingContent(room,payload,'Peer','18:17','alias',91000,'peer',1800,99000);
  assert.equal(rec.deleteAt,1895000);
});
test('untimed calls and screenshot alerts are not given the current chat timer on restore',async()=>{
  const {c,room}=harness();const rec=call();room.messages.push(rec);
  await c.processIncomingContent(room,JSON.stringify({type:'call-event',text:rec.content}),'Peer','18:17','alias',91000,'peer',0,95000);
  assert.ok(!rec.deleteAt);
  assert.equal(c.callHistoryFamily({kind:'sys',captureEvent:true,content:'Peer took a screenshot'}),'');
});


test('already-read calls loaded in the background resume their old deadline and expire',async()=>{
  const {c,room,scheduled}=harness();
  await c.applyRestoredHistory(room,[{id:'restored',seq:1,type:'message',from:'peer',ts:90000,
    content:JSON.stringify({type:'call-event',text:'Encrypted call · 00:19 · 18:17'}),
    deleteTimerSeconds:1,readAt:90000}],100000,{confirmReads:false});
  assert.equal(room.messages[0].deleteAt,91000);assert.equal(scheduled[0].delay,0);
  scheduled[0].cb();assert.equal(room.messages.length,0);
});
