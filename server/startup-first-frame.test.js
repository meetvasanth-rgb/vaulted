'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../client/index.html'), 'utf8');
const start = source.indexOf('let startupFirstFrameReady = false;');
const end = source.indexOf('const VAULTLIX_LANGUAGE_KEY', start);

function harness() {
  const frames = [], tasks = [], marks = [], calls = [];
  const context = vm.createContext({
    requestAnimationFrame: callback => frames.push(callback),
    setTimeout: callback => tasks.push(callback),
    performance: { mark: name => marks.push(name) },
    calls,
  });
  vm.runInContext(source.slice(start, end), context);
  return { frames, tasks, marks, calls, run: code => vm.runInContext(code, context) };
}

test('startup work cannot run in the first frame callback before the screen paints', async () => {
  const h = harness();
  h.run("afterStartupFirstFrame('refresh', () => calls.push('refresh'))");
  let restored = false;
  const ready = h.run('waitForStartupFirstFrame()');
  ready.then(() => { restored = true; });
  h.frames.shift()();
  await Promise.resolve();
  assert.equal(restored, false);
  assert.deepEqual(h.calls, []);
  h.frames.shift()();
  await Promise.resolve();
  assert.equal(restored, false, 'second frame must still yield to the browser');
  h.tasks.shift()();
  await ready;
  assert.equal(restored, true);
  assert.deepEqual(h.marks, ['vaultlix-first-screen-painted']);
  assert.deepEqual(h.calls, [], 'optional refreshes get a separate task');
  h.tasks.shift()();
  assert.deepEqual(h.calls, ['refresh']);
});

test('repeated renders coalesce optional work and a failing task does not stop the rest', async () => {
  const h = harness();
  h.run("afterStartupFirstFrame('refresh', () => calls.push('old'))");
  h.run("afterStartupFirstFrame('refresh', () => calls.push('latest'))");
  h.run("afterStartupFirstFrame('failure', () => { throw new Error('optional'); })");
  h.run("afterStartupFirstFrame('last', () => calls.push('last'))");
  const ready = h.run('waitForStartupFirstFrame()');
  assert.equal(h.run('waitForStartupFirstFrame()'), ready);
  h.frames.shift()(); h.frames.shift()(); h.tasks.shift()();
  await ready;
  h.tasks.shift()();
  assert.deepEqual(h.calls, ['latest', 'last']);
  h.run("afterStartupFirstFrame('refresh', () => calls.push('live'))");
  assert.deepEqual(h.calls, ['latest', 'last', 'live']);
});

test('inbox paint boundary stays ahead of room registration and verified restoration', () => {
  const startup = source.slice(source.indexOf("window.addEventListener('DOMContentLoaded', async () => {"));
  const seed = startup.indexOf('rooms.set(room.code, room);');
  const purge = startup.indexOf('purgeExpiredDeleteLedgerCopies(room);');
  const paint = startup.indexOf('await waitForStartupFirstFrame();');
  const registration = startup.indexOf('if (room) addRoomToState(room);');
  const restore = startup.indexOf('await restoreStartupRooms(');
  assert.ok(purge > 0 && seed > purge && paint > seed && registration > paint && restore > registration);
  assert.ok(startup.indexOf('const idx = startupAccount') < seed, 'signed-out sessions remain excluded');
  assert.match(startup.slice(seed, paint), /!quickLockActive/);
});
