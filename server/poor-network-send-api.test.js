const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const webpush = require('web-push');

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function post(base, path, body) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.json();
}

test('lost send responses retry once and receipt probes repair old acknowledgements', {timeout:15000}, async t => {
  const port = await freePort();
  const snapshotDir = await mkdtemp(join(tmpdir(), 'vaultlix-expiry-test-'));
  const vapid = webpush.generateVAPIDKeys();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: join(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      SNAPSHOT_DIR: snapshotDir,
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      TEST_ONE_TIME_ROOM_TTL_MS: '60000',
      TEST_ROOM_EXPIRY_SWEEP_MS: '25',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
    await rm(snapshotDir, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('test server did not start')), 5000);
    child.stdout.on('data', chunk => {
      if (chunk.toString().includes(`Vaultlix on port ${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', code => reject(new Error(`test server exited early (${code})`)));
  });

  const base = `http://127.0.0.1:${port}`;
  const created = await post(base,'/api/create',{name:'Network retry test'});
  const peer = await post(base,'/api/join',{code:created.code,name:'Peer'});
  const auth = {code:created.code,token:created.token};
  const request = {...auth,msgId:'retry-stable-one',content:'v2:opaque-test-ciphertext'};
  const accepted = await post(base,'/api/send',request); // Pretend this response was lost on the phone.
  assert.equal(accepted.ok,true);
  const ownPoll = await post(base,'/api/poll',{...auth,lastSeq:0,full:1});
  const repeated = await post(base,'/api/send',request);
  assert.equal(repeated.ok,true);assert.equal(repeated.duplicate,true);assert.equal(repeated.seq,accepted.seq);
  assert.equal(repeated.deliveredAt,null,'a sender reopening must not fake delivery');
  const received = await post(base,'/api/poll',{code:created.code,token:peer.token,lastSeq:0,full:1,explicitDeliveryAck:true});
  assert.equal(received.messages.filter(message=>message.id===request.msgId).length,1);
  const beforeDeviceAck = await post(base,'/api/send',request);
  assert.equal(beforeDeviceAck.deliveredAt,null,'writing the recipient poll response is not device acknowledgement');
  await post(base,'/api/mark-delivered',{...auth,msgIds:[request.msgId]});
  assert.equal((await post(base,'/api/send',request)).deliveredAt,null,'a sender cannot acknowledge their own delivery');
  await post(base,'/api/mark-delivered',{code:created.code,token:peer.token,msgIds:[request.msgId]});
  assert.ok((await post(base,'/api/send',request)).deliveredAt);
  await post(base,'/api/read',{code:created.code,token:peer.token,msgIds:[request.msgId]});
  const acknowledged = await post(base,'/api/send',request);
  assert.ok(acknowledged.deliveredAt);assert.ok(acknowledged.readAt);
  assert.equal(acknowledged.seq,accepted.seq);
  const repair = await post(base,'/api/poll',{...auth,lastSeq:999,lastReceiptSeq:999,lastReadReceiptSeq:999,pendingReceiptIds:[request.msgId]});
  assert.equal(repair.readReceipts.length,1);assert.equal(repair.readReceipts[0].msgId,request.msgId);
  assert.ok(repair.readReceipts[0].readAt);
  const collision = await post(base,'/api/send',{...request,token:peer.token});
  assert.ok(collision.error);
  const call = {...auth,msgId:'call-event-shared-fixture',content:'v:call-ciphertext'};
  assert.equal((await post(base,'/api/send',call)).ok,true);
  assert.equal((await post(base,'/api/send',{...call,token:peer.token})).duplicate,true,'both call endpoints keep their existing shared event ID');
});
