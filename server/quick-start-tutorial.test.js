'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const client = fs.readFileSync(path.join(__dirname, '../client/index.html'), 'utf8');
function source(name) {
  const start = client.indexOf(`function ${name}(`);
  assert.ok(start >= 0);
  return client.slice(start, client.indexOf('\n}', start) + 2);
}
function harness() {
  const storage = new Map();
  const classes = new Set();
  let account = { accountId:'new-user' }, selections = 0, continued = 0;
  const video = { paused:0, loaded:0, pause() { this.paused++; }, load() { this.loaded++; }, removeAttribute(name) { delete this[name]; } };
  const overlay = { classList:{ contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name) } };
  const context = vm.createContext({ QUICK_START_KEY_PREFIX:'tutorial:', loadAccountState:() => account,
    localStorage:{ getItem:key => storage.get(key), setItem:(key, value) => storage.set(key, value) },
    document:{ getElementById:id => ({ 'quick-start-overlay':overlay, 'quick-start-video':video, 'quick-start-skip':{ focus() {} } })[id] },
    selectQuickStartVideo() { selections++; }, maybeOpenFirstConnectionGuide() { continued++; },
  });
  vm.runInContext(['quickStartKey', 'maybeOpenQuickStart', 'dismissQuickStart'].map(source).join('\n'), context);
  return { context, storage, classes, video, selections:() => selections, continued:() => continued, account:value => { account = value; } };
}
test('tutorial appears only for a newly created account explicitly marked pending', () => {
  const h = harness();
  assert.equal(h.context.maybeOpenQuickStart(), false);
  h.storage.set('tutorial:new-user', 'pending');
  assert.equal(h.context.maybeOpenQuickStart(), true);
  assert.equal(h.classes.has('open'), true);
  assert.equal(h.selections(), 1);
  assert.equal(h.context.maybeOpenQuickStart(), true);
  assert.equal(h.selections(), 1, 'a repeated callback must not restart a watched video');
  h.account({ accountId:'existing-user' });
  assert.equal(h.context.maybeOpenQuickStart(), false);
});
test('skipping or continuing stops playback, releases media and remembers completion per account', () => {
  const h = harness();
  h.storage.set('tutorial:new-user', 'pending');
  h.context.maybeOpenQuickStart();
  h.video.src = '/media/quick-start-invite.v1.mp4';
  h.context.dismissQuickStart();
  assert.equal(h.storage.get('tutorial:new-user'), 'complete');
  assert.equal(h.classes.has('open'), false);
  assert.equal(h.video.paused, 1);
  assert.equal(h.video.src, undefined);
  assert.equal(h.continued(), 1);
  assert.equal(h.context.maybeOpenQuickStart(), false);
});
test('switching tutorials pauses playback without automatically starting the next video', () => {
  const video = { pause() { this.paused = true; }, load() {}, setAttribute(name, value) { this[name] = value; } };
  const buttons = ['invite', 'portrait'].map(topic => ({ dataset:{quickStart:topic}, setAttribute(name,value) { this[name] = value; } }));
  const context = vm.createContext({ document:{ getElementById:id => id === 'quick-start-video' ? video : {}, querySelectorAll:() => buttons } });
  vm.runInContext(source('selectQuickStartVideo'), context);
  context.selectQuickStartVideo('portrait');
  assert.equal(video.paused, true);
  assert.equal(video.src, '/media/quick-start-portrait.v1.mp4');
  assert.equal(buttons[1]['aria-pressed'], 'true');
  assert.equal(buttons[0]['aria-pressed'], 'false');
  assert.doesNotMatch(source('selectQuickStartVideo'), /\.play\(/);
  const markup = client.match(/<video id="quick-start-video"[^>]*>/)[0];
  assert.match(markup, /controls playsinline preload="none"/);
  assert.doesNotMatch(markup, /autoplay/);
  assert.match(client, /if \(document.hidden\) document.getElementById\('quick-start-video'\)\?\.pause\(\)/);
});
test('both tutorial assets and posters exist, while the inbox no longer inserts an avatar offer', () => {
  for (const topic of ['invite','portrait']) for (const extension of ['mp4','jpg']) {
    assert.ok(fs.statSync(path.join(__dirname, `../client/media/quick-start-${topic}.v1.${extension}`)).size > 1000);
  }
  assert.doesNotMatch(source('renderVaultList'), /avatarOfferHtml\(/);
  assert.match(client, /onclick="closeProfilePhotoMenu\(\);openAvatarBuilder\(\)">Create my avatar/);
  assert.match(client, /localStorage.setItem\(quickStartKey\(\), 'pending'\)/);
  assert.match(source('maybeOpenFirstConnectionGuide'), /if \(maybeOpenQuickStart\(\)\) return true/);
});
