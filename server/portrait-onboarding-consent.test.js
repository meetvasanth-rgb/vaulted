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
  return client.slice(client.slice(start - 6, start) === 'async ' ? start - 6 : start, client.indexOf('\n}', start) + 2);
}
function consentContext(checked) {
  const storage = new Map();
  const checkbox = { checked, focus() { this.focused = true; } };
  const context = vm.createContext({
    PORTRAIT_STUDIO_CONSENT_KEY: 'consent', PORTRAIT_STUDIO_CONSENT_VERSION: 1,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    document: { getElementById: id => id === 'account-terms-consent' ? checkbox : null },
    toast() {},
  });
  vm.runInContext(['portraitStudioConsentGranted', 'setPortraitStudioConsent', 'updatePortraitStudioConsentStatus', 'requireAccountTerms'].map(source).join('\n'), context);
  return { context, checkbox, storage };
}
test('terms remain unchecked and disclose selected-photo processing before acceptance', () => {
  const label = client.match(/<label class="account-terms-consent">[\s\S]*?<\/label>/)[0];
  assert.doesNotMatch(label, /\bchecked\b/);
  assert.match(label, /OpenAI or Google Gemini/);
  assert.match(label, /No photo is uploaded automatically/);
  assert.doesNotMatch(client, /data-native-onboarding-page="portrait-consent"/);
});
test('unchecked terms cannot grant portrait permission', () => {
  const { context, checkbox, storage } = consentContext(false);
  assert.equal(context.requireAccountTerms(), false);
  assert.equal(context.portraitStudioConsentGranted(), false);
  assert.equal(storage.size, 0);
  assert.equal(checkbox.focused, true);
});
test('explicit terms acceptance records permission and withdrawal still revokes it', () => {
  const { context } = consentContext(true);
  assert.equal(context.requireAccountTerms(), true);
  assert.equal(context.portraitStudioConsentGranted(), true);
  context.setPortraitStudioConsent(false);
  assert.equal(context.portraitStudioConsentGranted(), false);
});
test('fresh onboarding skips the former portrait step without granting permission', async () => {
  let next;
  const context = vm.createContext({ nativeOnboardingPage: 'welcome', openNativeOnboarding: page => { next = page; } });
  vm.runInContext(source('advanceNativeOnboarding'), context);
  await context.advanceNativeOnboarding();
  assert.equal(next, 'identity');
});
test('an interrupted legacy portrait step resumes at identity', () => {
  let rendered;
  const storage = new Map();
  const context = vm.createContext({ NATIVE_ONBOARDING_KEY: 'onboarding',
    localStorage: { setItem: (key, value) => storage.set(key, value) }, showScreen() {},
    renderNativeOnboarding: page => { rendered = page; },
  });
  vm.runInContext(source('openNativeOnboarding'), context);
  context.openNativeOnboarding('portrait-consent');
  assert.equal(rendered, 'identity');
  assert.equal(storage.get('onboarding'), 'identity');
});
