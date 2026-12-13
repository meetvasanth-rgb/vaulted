'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { guardedSocketTask } = require('./socket-task');

test('a failed asynchronous socket check closes only that socket', async () => {
  const closed=[];
  const ws={close(...args){closed.push(args);}};
  const originalError=console.error;
  const logged=[];
  console.error=(...args)=>logged.push(args);
  try {
    guardedSocketTask(ws,'Signal socket authentication failed',async()=>{
      throw Error('Synthetic database timeout');
    })();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(closed,[[1011,'Temporary server error']]);
    assert.match(logged[0].join(' '),/Synthetic database timeout/);
  } finally {console.error=originalError;}
});

const { serializedSocketTask } = require('./socket-task');

test('call signals keep arrival order even when the first authorization is delayed', async () => {
  let release;
  const blocked = new Promise(resolve => { release=resolve; });
  const received=[];
  const ws={close(){assert.fail('healthy signal queue must stay open');}};
  const task=serializedSocketTask(ws,'Signal failed',async seq=>{
    if(seq===1) await blocked;
    received.push(seq);
  });
  const first=task(1), second=task(2), third=task(3);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(received,[]);
  release();await Promise.all([first,second,third]);
  assert.deepEqual(received,[1,2,3]);
});

test('signal queue overload closes only that socket and drops queued work', async () => {
  let release;const blocked=new Promise(resolve=>{release=resolve;});
  const closed=[],received=[];
  const task=serializedSocketTask({close(...args){closed.push(args);}},'Signal failed',async seq=>{
    if(seq===1)await blocked;received.push(seq);
  },2);
  const first=task(1);await Promise.resolve();const second=task(2);task(3);
  release();await Promise.all([first,second]);
  assert.deepEqual(closed,[[1008,'Too many pending signals']]);assert.deepEqual(received,[1]);
});

test('a failed signal check closes the socket without processing later frames', async () => {
  const closed=[],received=[],logged=[];const original=console.error;console.error=(...a)=>logged.push(a);
  try {
    const task=serializedSocketTask({close(...args){closed.push(args);}},'Signal failed',async seq=>{
      received.push(seq);throw Error('Synthetic failure');
    });
    await Promise.all([task(1),task(2)]);
    assert.deepEqual(received,[1]);assert.deepEqual(closed,[[1011,'Temporary server error']]);assert.equal(logged.length,1);
  }finally{console.error=original;}
});
