'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const source=fs.readFileSync(require.resolve('../client/index.html'),'utf8');
function section(start,end){const a=source.indexOf(start);assert.ok(a>=0);return source.slice(a,source.indexOf(end,a));}
function timers(){const jobs=[];return {jobs,setTimeout(fn,ms){const j={fn,ms};jobs.push(j);return j;},clearTimeout(j){if(j)j.cleared=true;}};}

test('a stuck local database open falls back and a later success closes the unused handle',async()=>{
 const clock=timers(),requests=[];
 const c=vm.createContext({...clock,window:{indexedDB:true},indexedDB:{open(){const r={};requests.push(r);return r;}}});
 vm.runInContext("let historyDbPromise=null;const HISTORY_DB_NAME='test';"+section('function historyDb() {','// The envelope worth keeping'),c);
 const pending=c.historyDb();assert.equal(pending,c.historyDb());
 clock.jobs[0].fn();assert.equal(await pending,null);
 const retry=c.historyDb();assert.equal(requests.length,2);
 let closed=0;requests[0].result={close(){closed++;}};requests[0].onsuccess();assert.equal(closed,1);
 requests[1].onerror();assert.equal(await retry,null);
});

test('a stuck readonly cache transaction aborts and lets network history proceed',async()=>{
 const clock=timers();let aborted=0,mode;
 const tx={objectStore:()=>({index:()=>({openCursor:()=>({})})}),abort(){aborted++;this.onabort();}};
 const c=vm.createContext({...clock,Number,HISTORY_LOAD_LIMIT:50,historyDb:async()=>({transaction(_name,m){mode=m;return tx;}}),IDBKeyRange:{bound:()=>({})}});
 vm.runInContext(section('async function historyStoreLoadPage(','// Newest HISTORY_LOAD_LIMIT'),c);
 const pending=c.historyStoreLoadPage('test-room');await new Promise(resolve=>setImmediate(resolve));
 assert.equal(mode,'readonly');clock.jobs[0].fn();
 assert.deepEqual(JSON.parse(JSON.stringify(await pending)),{messages:[],hasMore:false});assert.equal(aborted,1);
});

test('backup-key recovery requests respect their explicit network deadline',async()=>{
 const clock=timers();let signal;
 const c=vm.createContext({...clock,AbortController,JSON,Number,fetch:async(_path,opts)=>{
   signal=opts.signal;return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted'))));
 }});
 vm.runInContext(section('async function api(path,','const ENCRYPTED_ATTACHMENT_PREFIX'),c);
 const pending=c.api('/api/account/fetch',{}, {timeoutMs:12000});
 assert.equal(clock.jobs[0].ms,12000);clock.jobs[0].fn();await assert.rejects(pending,/aborted/);assert.equal(signal.aborted,true);
});

test('an unavailable conversation produces a retry state rather than an endless placeholder',async()=>{
 const c=vm.createContext({restoreLocalHistory:async()=>[],historyRestoreSyncPlan:()=>({request:{}}),api:async()=>({roomGone:true}),console:{error(){}}});
 vm.runInContext(section('async function restoreRoomHistory(room) {','function restoreRoomHistoryInBackground'),c);
 const room={};await c.restoreRoomHistory(room);assert.equal(room.historyLoadFailed,true);assert.notEqual(room.historyLoaded,true);
});

 test('a failed local restore also leaves a retryable conversation',async()=>{
 const c=vm.createContext({restoreLocalHistory:async()=>{throw Error('cache failed');},console:{error(){}}});
 vm.runInContext(section('async function restoreRoomHistory(room) {','function restoreRoomHistoryInBackground'),c);
 const room={};await c.restoreRoomHistory(room);assert.equal(room.historyLoadFailed,true);
});
