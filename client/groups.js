'use strict';

async function importPrivateGroupKey(encoded) {
  return crypto.subtle.importKey('raw', base64UrlToBytes(encoded), { name:'AES-GCM' }, false, ['encrypt','decrypt']);
}

async function encryptPrivateGroupValue(encodedKey, value) {
  const key = await importPrivateGroupKey(encodedKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name:'AES-GCM', iv }, key, plain));
  const packed = new Uint8Array(iv.length + encrypted.length);
  packed.set(iv); packed.set(encrypted, iv.length);
  return `g1:${bytesToBase64(packed)}`;
}

async function decryptPrivateGroupValue(encodedKey, value) {
  if (!encodedKey || typeof value !== 'string' || !value.startsWith('g1:')) throw new Error('GROUP_KEY');
  const raw = Uint8Array.from(atob(value.slice(3)), character => character.charCodeAt(0));
  const key = await importPrivateGroupKey(encodedKey);
  const plain = await crypto.subtle.decrypt({ name:'AES-GCM', iv:raw.slice(0,12) }, key, raw.slice(12));
  return new TextDecoder().decode(plain);
}

function groupMemberLabel(group, accountId) {
  const member = group?.members?.find(candidate => candidate.accountId === accountId);
  return member?.displayName || (accountId === loadAccountState()?.accountId ? 'You' : 'Member');
}

const MAX_PRIVATE_GROUP_FILE_BYTES = 100 * 1024 * 1024;
const MAX_PRIVATE_GROUP_ATTACHMENT_BYTES = 192 * 1024 * 1024;
const PRIVATE_GROUP_AVATAR_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3"/><circle cx="17" cy="9" r="2.5"/><path d="M3 20v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2M15 14.5a4 4 0 0 1 6 3.5v2"/></svg>';

function privateGroupAvatarMarkup(group) {
  const image = safeProfileImageUri(group?.profileImage);
  return image ? `<img src="${escHtml(image)}" alt=""/>` : PRIVATE_GROUP_AVATAR_SVG;
}

function renderPrivateGroupProfile(group = privateGroups.get(activePrivateGroupId)) {
  if (!group) return;
  const avatar = privateGroupAvatarMarkup(group);
  const header = document.getElementById('group-chat-avatar');
  const info = document.getElementById('group-profile-avatar');
  if (header) header.innerHTML = avatar;
  if (info) info.innerHTML = avatar;
  const name = document.getElementById('group-profile-name');
  if (name) name.textContent = group.name || 'Private group';
}

function canEditPrivateGroupProfile(group, state = loadAccountState()) {
  const member = group?.members?.find(candidate => candidate.accountId === state?.accountId);
  return !!member && (member.role === 'owner' || member.role === 'admin');
}
let privateGroupVoiceRecorder = null;
let privateGroupVoiceStream = null;
let privateGroupVoiceChunks = [];
let privateGroupVoiceStartedAt = 0;
let openingPrivateGroupId = null;
let privateGroupOpenRequestId = 0;
const PRIVATE_GROUP_PRELOAD_CONCURRENCY = 3;
const privateGroupPreloadTasks = new Map();
const privateGroupPreloadQueue = [];
let privateGroupPreloadActive = 0;

function pumpPrivateGroupPreloads() {
  while (privateGroupPreloadActive < PRIVATE_GROUP_PRELOAD_CONCURRENCY && privateGroupPreloadQueue.length) {
    const entry = privateGroupPreloadQueue.shift();
    if (!entry || privateGroupPreloadTasks.get(entry.id) !== entry) continue;
    privateGroupPreloadActive++;
    pollPrivateGroup(false, entry.id).then(entry.resolve, () => entry.resolve(false)).finally(() => {
      if (privateGroupPreloadTasks.get(entry.id) === entry) privateGroupPreloadTasks.delete(entry.id);
      privateGroupPreloadActive--;
      pumpPrivateGroupPreloads();
    });
  }
}

function preloadPrivateGroup(id, { priority = false } = {}) {
  const group = privateGroups.get(id);
  if (!group || !hasPrivateGroupKeys(group)) return Promise.resolve(false);
  const existing = privateGroupPreloadTasks.get(id);
  if (existing) {
    if (priority) {
      const index = privateGroupPreloadQueue.indexOf(existing);
      if (index > 0) {
        privateGroupPreloadQueue.splice(index, 1);
        privateGroupPreloadQueue.unshift(existing);
      }
    }
    return existing.promise;
  }
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  const entry = { id, promise, resolve };
  privateGroupPreloadTasks.set(id, entry);
  if (priority) privateGroupPreloadQueue.unshift(entry); else privateGroupPreloadQueue.push(entry);
  pumpPrivateGroupPreloads();
  return promise;
}

function preloadPrivateGroupsInBackground() {
  for (const group of privateGroups.values()) preloadPrivateGroup(group.id).catch(() => {});
}

function updatePrivateGroupComposer() {
  const footer = document.getElementById('group-chat-footer');
  const input = document.getElementById('group-message-input');
  resizeChatComposer(input);
  const hasText = !!String(input?.value || '').trim();
  footer?.classList.toggle('has-text', hasText);
  if (hasText) sendPrivateGroupActivity('typing');
}

// ---- who is typing / recording ----------------------------------------------
// The other members see a picture, a small bubble (dots for typing, a microphone for a voice note) and
// a line naming them, like a direct chat. These are live signs of life only: nothing is stored, each is
// repeated every couple of seconds, and each disappears three seconds after the last one.
const GROUP_ACTIVITY_INTERVAL_MS = 2000;
const GROUP_ACTIVITY_VISIBLE_MS = 3200;
let groupActivitySentAt = { typing:0, recording:0 };
let groupActivityTimer = null;
const groupActivityUntil = new Map(); // groupId -> Map(accountId -> { activity, until })

function sendPrivateGroupActivity(activity, now = Date.now()) {
  const state = loadAccountState();
  const groupId = activePrivateGroupId;
  if (!state || !groupId || now - groupActivitySentAt[activity] < GROUP_ACTIVITY_INTERVAL_MS) return false;
  groupActivitySentAt[activity] = now;
  api('/api/groups/typing', { accountId:state.accountId, sessionToken:state.sessionToken, groupId, activity }).catch(() => {});
  return true;
}

function handleGroupTypingEvent(message, now = Date.now()) {
  const state = loadAccountState();
  if (!message || typeof message.groupId !== 'string' || typeof message.accountId !== 'string') return;
  if (!state || message.accountId === state.accountId || !privateGroups.has(message.groupId)) return;
  const typers = groupActivityUntil.get(message.groupId) || new Map();
  typers.set(message.accountId, { activity:message.activity === 'recording' ? 'recording' : 'typing', until:now + GROUP_ACTIVITY_VISIBLE_MS });
  groupActivityUntil.set(message.groupId, typers);
  renderPrivateGroupActivity(now);
  clearTimeout(groupActivityTimer);
  groupActivityTimer = setTimeout(() => renderPrivateGroupActivity(), GROUP_ACTIVITY_VISIBLE_MS + 50);
}

// A new message from someone ends their typing; everyone else repeats theirs within two seconds.
function clearPrivateGroupActivity(groupId) {
  groupActivityUntil.delete(groupId);
  renderPrivateGroupActivity();
}

function groupActivityLabel(names, recording) {
  if (!names.length) return '';
  if (recording && names.length === 1) return `${names[0]} is recording a voice note…`;
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return `${names[0]} and ${names.length - 1} other${names.length - 1 === 1 ? '' : 's'} are typing…`;
}

function renderPrivateGroupActivity(now = Date.now()) {
  const holder = document.getElementById('group-typing');
  if (!holder) return;
  const groupId = activePrivateGroupId;
  const group = groupId ? privateGroups.get(groupId) : null;
  const typers = groupId ? groupActivityUntil.get(groupId) : null;
  const active = [];
  if (typers) {
    for (const [accountId, entry] of typers) {
      if (entry.until <= now) typers.delete(accountId);
      else active.push({ accountId, activity:entry.activity });
    }
  }
  if (!group || !active.length) { holder.hidden = true; holder.replaceChildren(); return; }
  const shown = active.slice(0, 3);
  const names = active.map(entry => groupMemberLabel(group, entry.accountId));
  const recording = active.every(entry => entry.activity === 'recording');
  const avatars = shown.map(entry => {
    const member = group.members?.find(candidate => candidate.accountId === entry.accountId);
    const image = displayProfileImageUri(member?.profileImage);
    const initial = Array.from(groupMemberLabel(group, entry.accountId))[0]?.toUpperCase() || '·';
    return `<span class="group-typing-avatar">${image ? `<img src="${escapeHtml(image)}" alt=""/>` : escapeHtml(initial)}</span>`;
  }).join('');
  const bubble = recording
    ? '<span class="group-typing-bubble group-typing-recording"><i></i><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg></span>'
    : '<span class="group-typing-bubble"><i class="t-dot"></i><i class="t-dot"></i><i class="t-dot"></i></span>';
  const label = groupActivityLabel(names, recording);
  holder.innerHTML = `<span class="group-typing-avatars">${avatars}</span>${bubble}<span class="group-typing-label">${escapeHtml(label)}</span>`;
  holder.setAttribute('aria-label', label);
  holder.hidden = false;
}

function showPrivateGroupAttachOptions() {
  closePrivateGroupAttachOptions();
  const button = document.getElementById('group-attach-btn');
  if (!button || !activePrivateGroupId) return;
  const rect = button.getBoundingClientRect();
  const popover = document.createElement('div');
  popover.id = 'group-attach-popover'; popover.className = 'attach-popover';
  popover.style.bottom = `${window.innerHeight - rect.top + 8}px`;
  popover.style.left = `${Math.max(8, rect.left - 4)}px`;
  popover.innerHTML = `
    <button type="button" class="attach-opt" data-input="group-camera-input"><span class="attach-opt-icon"><svg viewBox="0 0 24 24"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h3.5l1.6-2.4c.2-.3.5-.6.9-.6h6c.4 0 .7.3.9.6L20.5 6H21a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="3.8"/></svg></span><span class="attach-opt-label">Camera</span></button>
    <button type="button" class="attach-opt" data-input="group-image-input"><span class="attach-opt-icon"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="1.7"/><path d="M21 15l-5.5-5.5a1.5 1.5 0 0 0-2.1 0L5 18"/></svg></span><span class="attach-opt-label">Gallery</span></button>
    <button type="button" class="attach-opt" data-input="group-file-input"><span class="attach-opt-icon"><svg viewBox="0 0 24 24"><path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="16" y2="17"/></svg></span><span class="attach-opt-label">File</span></button>
    <button type="button" class="attach-opt" data-input="group-photo-document-input"><span class="attach-opt-icon"><svg viewBox="0 0 24 24"><path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><rect x="8" y="11" width="8" height="6" rx="1"/><circle cx="10.5" cy="13.5" r=".8"/><path d="m9 16 2-2 1.5 1.5 1-1 1.5 1.5"/></svg></span><span class="attach-opt-label">Photo file</span></button>
    <button type="button" class="attach-opt" id="group-attach-gif"><span class="attach-opt-icon" style="font-weight:800;font-size:12px;color:#682C43">GIF</span><span class="attach-opt-label">GIF</span></button>`;
  document.body.appendChild(popover);
  for (const option of popover.querySelectorAll('[data-input]')) option.onclick = event => {
    event.stopPropagation(); const id = option.dataset.input; closePrivateGroupAttachOptions(); document.getElementById(id)?.click();
  };
  popover.querySelector('#group-attach-gif').onclick = event => {
    event.stopPropagation(); closePrivateGroupAttachOptions(); openKlipyPicker('group');
  };
  setTimeout(() => document.addEventListener('click', privateGroupAttachOutsideClick), 0);
}

function closePrivateGroupAttachOptions() {
  document.getElementById('group-attach-popover')?.remove();
  document.removeEventListener('click', privateGroupAttachOutsideClick);
}

function privateGroupAttachOutsideClick(event) {
  const popover = document.getElementById('group-attach-popover');
  if (popover && !popover.contains(event.target) && !event.target.closest('#group-attach-btn')) closePrivateGroupAttachOptions();
}

async function uploadPrivateGroupAttachment(state, group, messageId, ciphertext) {
  const size = new Blob([ciphertext]).size;
  if (size < 1 || size > MAX_PRIVATE_GROUP_ATTACHMENT_BYTES) throw new Error('Attachment is too large');
  const prepared = await api('/api/groups/attachment/prepare', { accountId:state.accountId, sessionToken:state.sessionToken,
    groupId:group.id, messageId, size });
  if (!prepared?.attachmentId || !prepared?.uploadUrl) throw new Error(prepared?.error || 'Could not prepare attachment');
  const url = new URL(prepared.uploadUrl, location.href);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') throw new Error('Unsafe attachment address');
  const response = await fetch(url.href, { method:'PUT', headers:{ 'Content-Type':prepared.contentType || 'application/octet-stream' }, body:ciphertext });
  if (!response.ok) throw new Error('Could not upload attachment');
  return prepared.attachmentId;
}

// Group attachments share the on-device download cache with one-to-one
// chats. The cache "room" is `group:<id>`, which can never collide with a
// conversation code.
function privateGroupCacheCode(groupId) { return `group:${groupId}`; }

const privateGroupDownloads = new Map();

// Leaving, deleting or being removed from a group takes everything saved for it
// on this device: its message history and its downloaded attachments.
function forgetPrivateGroupData(groupId) {
  if (!groupId) return;
  secureNativeClearConversation(privateGroupCacheCode(groupId));
}

const privateGroupNativePreviewJobs = new Set();

function queuePrivateGroupNativePreview(group, message) {
  const key = `${group?.id || ''}:${message?.id || ''}`;
  if (!isNativeApp() || !group?.id || !message?.id || !message.attachment || privateGroupNativePreviewJobs.has(key)) return;
  const accountId = loadAccountState()?.accountId;
  const isVideo = message.attachment.type === 'group-file' && String(message.attachment.mime || '').startsWith('video/');
  if (!['group-image','group-album'].includes(message.attachment.type) && !isVideo) return;
  privateGroupNativePreviewJobs.add(key);
  return Promise.resolve().then(async () => {
    let attachment;
    if (isVideo) {
      const source = message.attachment.videoThumb || (message.attachment.data
        ? await createVideoAttachmentThumbnailFromBase64(message.attachment.data, message.attachment.mime) : null);
      const videoThumb = source ? await makeTinyThumbnail(source, 'image/jpeg', 320, 0.64) : null;
      if (!videoThumb) return;
      attachment = { ...message.attachment, data:'', videoThumb, previewOnly:true };
    } else if (message.attachment.type === 'group-image') {
      const data = await makeTinyThumbnail(message.attachment.data, message.attachment.mime, 320, 0.64);
      if (!data) return;
      attachment = { ...message.attachment, data, mime:'image/jpeg', previewOnly:true };
    } else {
      const items = await Promise.all((message.attachment.items || []).map(async item => {
        const data = await makeTinyThumbnail(item.data, item.mime, 180, 0.56);
        return data ? { ...item, data, mime:'image/jpeg', previewOnly:true } : null;
      }));
      attachment = { ...message.attachment, items:items.filter(Boolean), previewOnly:true };
      if (!attachment.items.length) return;
    }
    if (loadAccountState()?.accountId !== accountId || privateGroups.get(group.id) !== group
        || cacheRecordErased(privateGroupCacheCode(group.id), message.id)
        || !nativeMessageCacheEligible(group, message) || (group.hiddenIds || []).includes(message.id)) return;
    const nativeRecord = {
      id:message.id, kind:'group-media-preview', createdAt:message.createdAt,
      senderId:message.senderId, attachmentId:message.attachmentId,
      attachment, nativeMediaPreview:true,
    };
    if (secureNativeStoreCompactMessage(privateGroupCacheCode(group.id), message.id, nativeRecord)) return;
    // Larger albums can still cross the synchronous native-bridge ceiling
    // after the normal preview pass. Retry with smaller tiles instead of
    // silently leaving that album uncached forever.
    if (message.attachment.type === 'group-album') {
      const items = await Promise.all((attachment.items || []).map(async item => {
        const data = await makeTinyThumbnail(item.data, item.mime, 120, 0.48);
        return data ? { ...item, data, mime:'image/jpeg', previewOnly:true } : null;
      }));
      if (items.some(Boolean)) secureNativeStoreCompactMessage(privateGroupCacheCode(group.id), message.id, {
        ...nativeRecord, attachment:{ ...attachment, items:items.filter(Boolean) },
      });
    }
  }).catch(() => {}).finally(() => privateGroupNativePreviewJobs.delete(key));
}

async function restorePrivateGroupNativePreviews(group) {
  const values = await secureNativeLoadMessages(privateGroupCacheCode(group.id), HISTORY_LOAD_LIMIT);
  const staged = [];
  const previews = new Map();
  for (const value of values || []) {
    let rec;
    try { rec = typeof value === 'string' ? JSON.parse(value) : value; } catch (_) { continue; }
    const envelope = stagedNotificationEnvelope(rec);
    if (envelope && !(group.hiddenIds || []).includes(envelope.id)
        && !cacheRecordErased(privateGroupCacheCode(group.id), envelope.id)) staged.push(envelope);
    if (rec?.kind === 'conversation-layout') { restoreConversationLayout(privateGroupCacheCode(group.id), rec); continue; }
    if (rec?.kind === 'group-media-preview' && rec.nativeMediaPreview && rec.attachment) previews.set(rec.id, rec);
  }
  if (staged.length && hasPrivateGroupKeys(group)) {
    const decoded = await decodePrivateGroupBatch(group, loadAccountState(), staged);
    mergePrivateGroupMessages(group, decoded);
    group.historyHydrated = true;
    group.notificationEnvelopeReady = true;
    // Leave messageCursor unchanged until a server response fills any gaps.
  }
  for (let index = 0; index < (group.messages || []).length; index++) {
    const current = group.messages[index]; const preview = previews.get(current.id);
    if (!preview || current.attachmentState !== 'loading' || current.attachmentId !== preview.attachmentId) continue;
    group.messages[index] = { ...current, attachmentState:'native-preview',
      attachment:preview.attachment, nativeMediaPreview:true };
  }
}

// The encrypted attachment text, from this device when it is already there.
// messageId ties the saved copy to its message, so deleting the message
// deletes the copy too.
function downloadPrivateGroupAttachment(state, group, attachmentId, messageId = '', options = {}) {
  const key = `${group.id}:${attachmentId}`;
  if (privateGroupDownloads.has(key)) return privateGroupDownloads.get(key);
  const job = fetchPrivateGroupAttachment(state, group, attachmentId, messageId, options).finally(() => privateGroupDownloads.delete(key));
  privateGroupDownloads.set(key, job);
  return job;
}

async function fetchPrivateGroupAttachment(state, group, attachmentId, messageId, options = {}) {
  const cacheCode = privateGroupCacheCode(group.id);
  const cached = await attachmentCacheGet(cacheCode, attachmentId);
  if (cached) return cached;
  let lastError = new Error('Could not open attachment');
  for (let attempt = 0; attempt < ATTACHMENT_DOWNLOAD_RETRY_DELAYS_MS.length; attempt++) {
    const delay = ATTACHMENT_DOWNLOAD_RETRY_DELAYS_MS[attempt];
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const controller = new AbortController();
    let stall = null;
    const armStall = () => { clearTimeout(stall); stall = setTimeout(() => controller.abort(), ATTACHMENT_STALL_MS); };
    armStall();
    try {
      const response = await fetch('/api/groups/attachment/content', { method:'POST', headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify({ accountId:state.accountId, sessionToken:state.sessionToken, groupId:group.id, attachmentId }),
        cache:'no-store', signal:controller.signal });
      if (!response.ok) { const error = new Error('Could not open attachment'); error.status = response.status; throw error; }
      const ciphertext = await readAttachmentBody(response, (received, total) => { armStall(); options.onProgress?.(received, total); });
      if (!ciphertext || new Blob([ciphertext]).size > MAX_PRIVATE_GROUP_ATTACHMENT_BYTES) throw Object.assign(new Error('Invalid attachment'), { status:422 });
      attachmentCachePut(cacheCode, attachmentId, messageId, ciphertext).catch(() => {});
      return ciphertext;
    } catch (error) {
      lastError = error;
      const status = Number(error?.status || 0);
      const retryable = !status || status === 404 || status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
      if (!retryable || attempt === ATTACHMENT_DOWNLOAD_RETRY_DELAYS_MS.length - 1) break;
    } finally { clearTimeout(stall); }
  }
  throw lastError;
}

async function sendPrivateGroupAttachment(payload, onProgress, groupId = activePrivateGroupId) {
  const state = loadAccountState(); const group = privateGroups.get(groupId);
  const key = group?.keys?.[group?.keyVersion];
  if (!state || !group || !key) throw new Error('Group encryption key is not ready');
  const messageId = newMsgId();
  const pending = { id:messageId, senderId:state.accountId, attachmentId:null, attachment:payload,
    createdAt:Date.now(), keyVersion:group.keyVersion, pending:true };
  group.messages = [...(group.messages || []), pending];
  if (group.id === activePrivateGroupId) renderPrivateGroupMessages(group);
  try {
    onProgress?.('Encrypting & sending…');
    const encryptedPayload = await encryptPrivateGroupValue(key, payload);
    const attachmentId = await uploadPrivateGroupAttachment(state, group, messageId, encryptedPayload);
    // We just made this ciphertext, so keep it: our own photo must not be downloaded back.
    attachmentCachePut(privateGroupCacheCode(group.id), attachmentId, messageId, encryptedPayload).catch(() => {});
    const ciphertext = await encryptPrivateGroupValue(key, { type:'group-attachment', attachmentId });
    const result = await api('/api/groups/send', { accountId:state.accountId, sessionToken:state.sessionToken,
      groupId:group.id, messageId, ciphertext, attachmentId });
    if (result.error) throw new Error(result.error);
    pending.attachmentId = attachmentId; pending.createdAt = result.createdAt; pending.keyVersion = result.keyVersion; pending.pending = false;
    queuePrivateGroupNativePreview(group, pending);
    group.updatedAt = result.createdAt;
    if (group.id === activePrivateGroupId) renderPrivateGroupMessages(group);
    renderVaultList();
  } catch (error) {
    group.messages = (group.messages || []).filter(message => message !== pending);
    if (group.id === activePrivateGroupId) renderPrivateGroupMessages(group);
    throw error;
  }
}

async function sendPrivateGroupGif(item, searchQuery) {
  const url = safeKlipyMediaUrl(item?.url); if (!url) return false;
  const state = loadAccountState(); const group = privateGroups.get(activePrivateGroupId);
  const key = group?.keys?.[group?.keyVersion]; if (!state || !group || !key) return false;
  const messageId = newMsgId();
  const payload = { type:'group-gif', id:String(item.id || ''), title:String(item.title || 'GIF').slice(0,200), url };
  const ciphertext = await encryptPrivateGroupValue(key, payload);
  const result = await api('/api/groups/send', { accountId:state.accountId, sessionToken:state.sessionToken,
    groupId:group.id, messageId, ciphertext });
  if (result.error) throw new Error(result.error);
  group.messages = [...(group.messages || []), { id:messageId, senderId:state.accountId, gif:payload,
    createdAt:result.createdAt, keyVersion:result.keyVersion }];
  group.updatedAt = result.createdAt; renderPrivateGroupMessages(group); renderVaultList(); closeKlipyPicker();
  const [locale, country] = klipyLocale();
  fetch(`https://api.klipy.com/v2/registershare?${new URLSearchParams({ key:KLIPY_API_KEY, id:payload.id, locale, country, q:searchQuery || '' })}`).catch(() => {});
  return true;
}

async function handlePrivateGroupFileSelect(event) {
  const files = Array.from(event.target.files || []); event.target.value = '';
  if (!files.length) return;
  const imageAsDocument = event.target.id === 'group-photo-document-input';
  const preparation = beginPhotoSendProgress(files.length,
    `Preparing ${files.length === 1 ? 'attachment' : files.length + ' attachments'}…`, null,
    files.find(file => String(file.type || '').startsWith('image/')) || null);
  // Images are prepared here but held back from sending — they're batched
  // into one caption-entry step below (showSendImageOptions, the same
  // dialog 1:1 chat uses), rather than sent immediately per file like every
  // other attachment type in this loop. One caption applies to the whole
  // picked batch, matching how 1:1 asks its view-once question once per
  // pick rather than once per photo.
  const imageItems = [];
  for (const [fileIndex, file] of files.entries()) {
    preparation.update(`Preparing ${fileIndex + 1} of ${files.length}…`);
    const isVideo = String(file.type || '').startsWith('video/');
    const isImage = String(file.type || '').startsWith('image/');
    if (isImage && !imageAsDocument) {
      if (file.size > MAX_PRIVATE_GROUP_FILE_BYTES) { toast(`“${file.name}” is too large — maximum 100MB`); continue; }
      try {
        const compressed = await compressImageFile(file);
        imageItems.push({ file, base64: compressed.base64, mime: compressed.mime, imagePreview: null });
      } catch (error) { toast(error.message || `“${file.name}” could not be prepared`); }
      continue;
    }
    let attachmentName = file.name;
    let currentVideoController = null;
    try {
      if (file.size > (isVideo ? MAX_VIDEO_SOURCE_BYTES : MAX_PRIVATE_GROUP_FILE_BYTES)) {
        toast(isVideo ? `“${file.name}” is too large — maximum 150MB` : `“${file.name}” is too large — maximum 100MB`);
        continue;
      }
      let base64, mime = file.type || 'application/octet-stream';
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const videoThumb = isVideo ? await createVideoAttachmentThumbnail(file) : null;
      currentVideoController = isVideo ? { cancelled:false, requestId:null } : null;
      const compressedVideo = isVideo ? await compressVideoFile(file, currentVideoController) : null;
      currentVideoController = null;
      if (isVideo && compressedVideo?.cancelled) continue;
      // Never fall back to the raw original when a video genuinely needed
      // compression and could not get under 100MB.
      if (isVideo && !compressedVideo) {
        toast(`“${file.name}” couldn’t be compressed under 100MB — try a shorter or lower-resolution video`);
        continue;
      }
      base64 = compressedVideo ? compressedVideo.base64 : await fileToBase64(file);
      if (compressedVideo) { attachmentName = compressedVideo.name; mime = compressedVideo.mime; }
      // Same first-page thumbnail and page count as direct conversations; both
      // ride inside the encrypted payload, never as plaintext.
      const pdfPreview = isPdfAttachment(mime, attachmentName) ? await createPdfFirstPagePreview(base64) : null;
      await sendPrivateGroupAttachment({ type:'group-file',
        name:String(attachmentName || 'Attachment').slice(0,180), mime, size:Math.ceil(base64.length * 3 / 4), data:base64,
        ...(videoThumb && safeImageDataUri('image/jpeg', videoThumb) ? { videoThumb } : {}),
        ...(pdfPreview ? { pdfPreview:pdfPreview.base64, pageCount:pdfPreview.pageCount } : {}) });
      toast(isVideo ? 'Video sent' : 'File sent');
    } catch (error) { toast(error.message || 'Attachment could not be sent'); }
  }

  preparation.close();
  if (imageItems.length) {
    // room is unused when onSend is provided — groups have their own send
    // pipeline (sendPrivateGroupAttachment), unrelated to 1:1's.
    showSendImageOptions(null, imageItems, {
      groupMode: true,
      onSend: async (caption, viewOnce, onProgress) => {
        if (imageItems.length > 1) {
          try {
            await sendPrivateGroupAttachment({ type:'group-album',
              items:imageItems.map(item => ({
                name:String(item.file.name || 'Photo').slice(0,180), mime:item.mime,
                size:Math.ceil(item.base64.length * 3 / 4), data:item.base64,
              })), ...(caption ? { caption } : {}) }, onProgress);
          } catch (error) {
            toast(error.message || 'The photo album could not be sent');
          }
        } else {
          const item = imageItems[0];
          try {
            await sendPrivateGroupAttachment({ type:'group-image',
              name:String(item.file.name || 'Photo').slice(0,180), mime:item.mime,
              size:Math.ceil(item.base64.length * 3 / 4), data:item.base64,
              ...(caption ? { caption } : {}) }, onProgress);
          } catch (error) { toast(error.message || `“${item.file.name}” could not be sent`); }
        }
        toast(imageItems.length > 1 ? 'Photos sent' : 'Photo sent');
      },
    });
  }
}

async function togglePrivateGroupVoiceRecording() {
  if (privateGroupVoiceRecorder?.state === 'recording') { privateGroupVoiceRecorder.stop(); return; }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') { toast('Voice recording is not available on this device'); return; }
  try {
    privateGroupVoiceStream = await navigator.mediaDevices.getUserMedia({ audio:true });
    privateGroupVoiceChunks = []; privateGroupVoiceStartedAt = Date.now();
    privateGroupVoiceRecorder = new MediaRecorder(privateGroupVoiceStream);
    privateGroupVoiceRecorder.ondataavailable = event => { if (event.data?.size) privateGroupVoiceChunks.push(event.data); };
    privateGroupVoiceRecorder.onstop = async () => {
      const duration = Math.max(1, Math.round((Date.now() - privateGroupVoiceStartedAt) / 1000));
      const mime = privateGroupVoiceRecorder?.mimeType || privateGroupVoiceChunks[0]?.type || 'audio/webm';
      const blob = new Blob(privateGroupVoiceChunks, { type:mime });
      privateGroupVoiceStream?.getTracks().forEach(track => track.stop()); privateGroupVoiceStream = null;
      document.querySelector('.group-mic-btn')?.classList.remove('recording');
      try {
        if (blob.size > MAX_PRIVATE_GROUP_FILE_BYTES) throw new Error('Voice note is too large — record a shorter note');
        toast('Sending voice note…');
        await sendPrivateGroupAttachment({ type:'group-voice', name:'Voice note', mime, duration, size:blob.size, data:await blobToBase64(blob) });
        toast('Voice note sent');
      } catch (error) { toast(error.message || 'Voice note could not be sent'); }
    };
    privateGroupVoiceRecorder.start(); document.querySelector('.group-mic-btn')?.classList.add('recording');
    // Tell the other members a voice note is being recorded, for as long as it is.
    sendPrivateGroupActivity('recording');
    const recordingBeat = setInterval(() => {
      if (privateGroupVoiceRecorder?.state === 'recording') sendPrivateGroupActivity('recording');
      else clearInterval(recordingBeat);
    }, GROUP_ACTIVITY_INTERVAL_MS);
    toast('Recording voice note — tap the microphone again to send');
    setTimeout(() => { if (privateGroupVoiceRecorder?.state === 'recording') privateGroupVoiceRecorder.stop(); }, 5 * 60 * 1000);
  } catch (error) { toast('Microphone permission is required for voice notes'); }
}

async function unwrapPrivateGroupKeys(serverGroup, local) {
  const keys = { ...(local?.keys || {}) };
  const room = rooms.get(serverGroup.wrapRoomCode);
  if (!room?.sharedKey) return keys;
  const wrapped = serverGroup.wrappedKeys || (serverGroup.wrappedKey ? { [serverGroup.keyVersion]:serverGroup.wrappedKey } : {});
  for (const [version, envelope] of Object.entries(wrapped)) {
    if (keys[version]) continue;
    try {
      const payload = JSON.parse(await decryptMsg(room, envelope));
      if (payload.type === 'private-group-key' && payload.groupKeyId === serverGroup.keyBinding && Number(payload.version) === Number(version)) keys[version] = payload.key;
    } catch (_) { console.warn('Private group key could not be opened', serverGroup.id, version); }
  }
  return keys;
}

// A device can lose its local copy of a group's keys while the encrypted
// account backup still holds them. Members can rebuild theirs from the server,
// but the creator generated the key locally and has no server copy, so the
// backup is their only way back. Read-only: fetch, decrypt with this
// account's master key, and merge in only key versions that are missing. Tried
// once per session so a backup without the key is not re-fetched on every poll.
let privateGroupBackupRestoreTried = false;

async function restorePrivateGroupKeysFromBackup() {
  if (privateGroupBackupRestoreTried) return false;
  privateGroupBackupRestoreTried = true;
  const state = loadAccountState();
  if (!state?.masterKey) return false;
  try {
    const [latest, history] = await Promise.all([
      api('/api/account/fetch', { accountId:state.accountId, sessionToken:state.sessionToken }),
      api('/api/account/recovery-candidates', { accountId:state.accountId, sessionToken:state.sessionToken }),
    ]);
    if (requireAccountReauthenticationForRecovery(latest, history)) return false;
    const bundles = [];
    for (const encryptedBundle of [latest?.bundle, ...((history?.candidates || []).map(item => item.bundle))].filter(Boolean)) {
      try { bundles.push(await aesDecryptJson(base64UrlToBytes(state.masterKey), encryptedBundle)); } catch (_) {}
    }
    if (!bundles.length) return false;
    let restored = false;
    for (const bundle of bundles) {
      for (const backedUp of bundle?.groups || []) {
        const group = privateGroups.get(backedUp?.id);
        if (!group || backedUp.ownerAccountId !== state.accountId || !hasPrivateGroupKeys(backedUp)) continue;
        const merged = { ...backedUp.keys, ...(group.keys || {}) };
        if (Object.keys(merged).length <= Object.keys(group.keys || {}).length) continue;
        group.keys = merged; restored = true;
        // Anything read while the key was missing was marked unavailable; read it again.
        group.messages = []; group.messageCursor = 0; group.historyHydrated = false;
        if (group.encryptedName && merged[group.keyVersion]) {
          try { group.name = await decryptPrivateGroupValue(merged[group.keyVersion], group.encryptedName); } catch (_) {}
        }
      }
    }
    return restored;
  } catch (error) { console.warn('Private group keys could not be restored from the backup'); return false; }
}

async function refreshPrivateGroups() {
  const state = loadAccountState();
  if (!state) return;
  const result = await api('/api/groups/list', { accountId:state.accountId, sessionToken:state.sessionToken });
  if (result.error) return;
  const stored = new Map(loadPrivateGroupSessions().map(group => [group.id, group]));
  const live = new Set();
  let receivedNewKey = false;
  for (const serverGroup of result.groups || []) {
    live.add(serverGroup.id);
    const local = privateGroups.get(serverGroup.id) || stored.get(serverGroup.id) || null;
    const keys = await unwrapPrivateGroupKeys(serverGroup, local);
    if (Object.keys(keys).length > Object.keys(local?.keys || {}).length) receivedNewKey = true;
    let name = local?.name || 'Private group';
    if (keys[serverGroup.keyVersion]) {
      try { name = await decryptPrivateGroupValue(keys[serverGroup.keyVersion], serverGroup.encryptedName); } catch (_) {}
    }
    let profileImage = safeProfileImageUri(local?.profileImage);
    const profileImageKeyVersion = Number(serverGroup.profileImageKeyVersion) || null;
    if (serverGroup.encryptedProfileImage && keys[profileImageKeyVersion]) {
      try { profileImage = safeProfileImageUri(await decryptPrivateGroupValue(keys[profileImageKeyVersion], serverGroup.encryptedProfileImage)); } catch (_) { profileImage = null; }
    } else if (!serverGroup.encryptedProfileImage) profileImage = null;
    privateGroups.set(serverGroup.id, { ...local, ...serverGroup, name, profileImage, keys,
      ownerAccountId:state.accountId, messages:local?.messages || [],
      unread:Math.max(0, Number(local?.unread) || 0),
      lastReadAt:local?.lastReadAt === undefined
        ? Math.max(0, Number(local?.updatedAt) || 0)
        : Math.max(0, Number(local?.lastReadAt) || 0) });
  }
  for (const id of [...privateGroups.keys()]) if (!live.has(id)) { forgetPrivateGroupData(id); privateGroups.delete(id); }
  if ([...privateGroups.values()].some(group => !group.keys?.[group.keyVersion])) await restorePrivateGroupKeysFromBackup();
  savePrivateGroupSessions();
  if (receivedNewKey) scheduleAccountSync();
  if (document.getElementById('s-vault-list')?.classList.contains('active')) renderVaultList();
  preloadPrivateGroupsInBackground();
  if (activePrivateGroupId && privateGroups.has(activePrivateGroupId)) {
    await preloadPrivateGroup(activePrivateGroupId, { priority:true });
    renderPrivateGroupMessages(privateGroups.get(activePrivateGroupId));
  }
  for (const group of privateGroups.values()) {
    if (group.ownerId === state.accountId && group.requiresRekey) rotatePrivateGroupKey(group).catch(error => console.error('Group rekey failed', error));
  }
}

function openCreateGroup() {
  const state = loadAccountState();
  if (!state) { openAccountPanel(); showAccountTab('login'); return; }
  const eligible = [...rooms.values()].filter(room => !roomConcealed(room) && room.sharedKey && room.peerPrivateNumber && room.ownerAccountId === state.accountId && !room.reconnectRequired);
  document.getElementById('group-contact-list').innerHTML = eligible.length
    ? eligible.map(room => `<label class="group-contact"><input type="checkbox" value="${escHtml(room.code)}"><span>${escHtml(roomDisplayLabel(room))}<small>${escHtml(formatPrivateNumber(room.peerPrivateNumber))}</small></span></label>`).join('')
    : '<div class="group-chat-empty" style="padding:24px">Connect with a friend before creating a group.</div>';
  document.getElementById('group-name-input').value = '';
  document.getElementById('group-contact-search').value = '';
  document.getElementById('group-create-overlay').classList.add('open');
}

function filterCreateGroupContacts(value) {
  const query = String(value || '').trim().toLocaleLowerCase();
  document.querySelectorAll('#group-contact-list .group-contact').forEach(row => {
    row.hidden = !!query && !row.textContent.toLocaleLowerCase().includes(query);
  });
}

function closeCreateGroup() { document.getElementById('group-create-overlay')?.classList.remove('open'); }

async function createPrivateGroup() {
  const state = loadAccountState();
  const name = String(document.getElementById('group-name-input')?.value || '').trim().replace(/\s+/g, ' ');
  const selectedCodes = [...document.querySelectorAll('#group-contact-list input:checked')].map(input => input.value);
  if (!state || name.length < 2 || name.length > 40) { toast('Enter a group name between 2 and 40 characters'); return; }
  if (!selectedCodes.length) { toast('Select at least one contact'); return; }
  const button = document.getElementById('group-create-submit');
  button.disabled = true; button.textContent = 'Creating…';
  try {
    const encodedKey = bytesToBase64UrlCompact(crypto.getRandomValues(new Uint8Array(32)));
    const encryptedName = await encryptPrivateGroupValue(encodedKey, name);
    const groupKeyId = bytesToBase64UrlCompact(crypto.getRandomValues(new Uint8Array(18)));
    const groupId = crypto.randomUUID();
    const members = [];
    for (const code of selectedCodes) {
      const room = rooms.get(code);
      if (!room?.sharedKey) throw new Error('One contact is not securely connected yet');
      const wrappedKey = await encryptMsg(room, JSON.stringify({ type:'private-group-key', groupKeyId, version:1, key:encodedKey }));
      members.push({ roomCode:code, wrappedKey });
    }
    const result = await api('/api/groups/create', { accountId:state.accountId, sessionToken:state.sessionToken,
      groupId, encryptedName, members, keyBinding:groupKeyId });
    if (result.error) throw new Error(result.error);
    privateGroups.set(result.group.id, { ...result.group, name, keys:{ 1:encodedKey }, ownerAccountId:state.accountId, messages:[], unread:0, historyHydrated:true });
    savePrivateGroupSessions(); scheduleAccountSync(); closeCreateGroup(); renderVaultList();
    toast('Private group created'); openPrivateGroup(result.group.id);
  } catch (error) { toast(error.message || 'Could not create the private group'); }
  finally { button.disabled = false; button.textContent = 'Create group'; }
}

// Puts the reader at the newest message, again after layout settles (the
// keyboard, fonts and images can still change the height a frame later).
function scrollPrivateGroupToLatest() {
  const body = document.getElementById('group-chat-body');
  if (!body) return;
  const code = privateGroupCacheCode(activePrivateGroupId);
  if (!restoreConversationViewport(body, code)) body.scrollTop = body.scrollHeight;
  requestAnimationFrame(() => {
    if (activePrivateGroupId && privateGroupCacheCode(activePrivateGroupId) === code && document.getElementById('group-chat')?.classList.contains('open')
        && !restoreConversationViewport(body, code)) body.scrollTop = body.scrollHeight;
  });
}

async function openPrivateGroup(id) {
  const group = privateGroups.get(id); if (!group) return;
  const state = loadAccountState();
  if (state && hasPrivateGroupKeys(group)) await restorePrivateGroupHistory(group, state);
  if (quickLockActive) return;
  if (document.getElementById('vaisha-panel')?.hidden === false) window.VaultlixVaisha?.close();
  stopViewportMedia(document.getElementById('chat-body'));
  const body = document.getElementById('group-chat-body');
  beginLatestConversationOpen(body, privateGroupCacheCode(id));
  if (body) body.dataset.layoutCode = '';
  const requestId = ++privateGroupOpenRequestId;
  openingPrivateGroupId = group.historyHydrated ? null : id;
  renderVaultList();
  try {
    activePrivateGroupId = id; group.unread = 0;
    group.lastReadAt = Math.max(Number(group.lastReadAt) || 0, Number(group.messageCursor) || 0,
      ...(group.messages || []).map(message => Number(message.createdAt) || 0));
    savePrivateGroupSessions();
    const input = document.getElementById('group-message-input');
    if (input) input.value = '';
    updatePrivateGroupComposer();
    document.getElementById('group-chat-title').textContent = group.name || 'Private group';
    document.getElementById('group-chat-sub').textContent = `${group.members?.length || 1} members · end-to-end encrypted`;
    renderPrivateGroupProfile(group);
    renderPrivateGroupMessages(group);
    retryTransientPrivateGroupAttachments(group);
    document.getElementById('group-chat').classList.add('open');
    document.getElementById('group-chat').setAttribute('aria-hidden','false');
    // The messages were drawn while the screen was still hidden, where a
    // scroll position cannot be set. Now that it is showing, start at the newest.
    scrollPrivateGroupToLatest();
    clearInterval(groupPollTimer); groupPollTimer = setInterval(() => pollPrivateGroup(false), 3000);
    // The normal path is already hydrated by the inbox preloader. If the
    // user taps during a cold launch, open the group shell immediately and
    // promote its queued preload instead of leaving them on the inbox.
    if (!group.historyHydrated) {
      const ready = await preloadPrivateGroup(id, { priority:true });
      if (requestId !== privateGroupOpenRequestId) return;
      if (!ready) { toast('Could not load this encrypted group. Try again.'); return; }
      renderPrivateGroupMessages(group);
    }
  } catch (error) {
    console.error('Private group open failed', error);
    if (requestId === privateGroupOpenRequestId) toast('Could not open this encrypted group. Try again.');
  } finally {
    if (requestId === privateGroupOpenRequestId) {
      openingPrivateGroupId = null;
      if (document.getElementById('s-vault-list')?.classList.contains('active')) renderVaultList();
    }
  }
}

function closePrivateGroup() {
  stopViewportMedia(document.getElementById('group-chat-body'));
  privateGroupLoadObserver?.disconnect();
  captureConversationViewport(document.getElementById('group-chat-body'), privateGroupCacheCode(activePrivateGroupId));
  privateGroupOpenRequestId++;
  openingPrivateGroupId = null;
  clearInterval(groupPollTimer); groupPollTimer = null;
  closePrivateGroupAttachOptions();
  if (privateGroupVoiceRecorder?.state === 'recording') {
    privateGroupVoiceRecorder.onstop = null; privateGroupVoiceRecorder.stop();
    privateGroupVoiceStream?.getTracks().forEach(track => track.stop()); privateGroupVoiceStream = null;
  }
  cancelPrivateGroupReply(); exitPrivateGroupSelectMode();
  activePrivateGroupId = null;
  renderPrivateGroupActivity();
  document.getElementById('group-chat')?.classList.remove('open');
  document.getElementById('group-chat')?.setAttribute('aria-hidden','true'); renderVaultList();
}

// ---- reply / reaction / delete plumbing ------------------------------------
// Reactions and deletes are small control messages in the same encrypted stream
// as ordinary messages. They are applied here and never drawn as bubbles.
const GROUP_REACTIONS = ['👍','❤️','😂','😮','😢','🙏'];
let groupReplyTo = null;
let groupEditingMessage = null;
let groupSelectMode = false;
const groupSelectedIds = new Set();

function sanitizeGroupReply(value) {
  if (!value || typeof value !== 'object') return undefined;
  const id = typeof value.id === 'string' && value.id.length <= 96 ? value.id : '';
  if (!id) return undefined;
  const kind = ['text', 'image', 'file', 'voice', 'gif'].includes(value.kind) ? value.kind : 'text';
  return { id, kind,
    name:String(value.name || '').slice(0, 60),
    text:String(value.text || '').slice(0, 160) };
}

function groupMessageKind(message) {
  if (message.attachment?.type === 'group-album') return 'album';
  if (message.attachment?.type === 'group-image') return 'image';
  if (message.attachment?.type === 'group-voice') return 'voice';
  if (message.attachment?.type === 'group-file') return 'file';
  if (message.gif) return 'gif';
  if (message.attachmentState) return 'attachment';
  return 'text';
}

function groupMessagePreview(message) {
  switch (groupMessageKind(message)) {
    case 'image': return 'Photo';
    case 'voice': return 'Voice note';
    case 'gif': return 'GIF';
    case 'attachment': return 'Attachment';
    case 'file': return message.attachment?.name || 'File';
    default: return String(message.text || '').slice(0, 160);
  }
}

// Which messages are shown and which reactions each carries, from the raw
// stream. A delete only counts when the person who sent it also sent the
// message it targets, so no member can remove another member's message.
// `hiddenIds` are this device's own "delete for me" choices.
function privateGroupDeletedIds(messages, hiddenIds = []) {
  const byId = new Map(messages.map(message => [message.id, message]));
  const deleted = new Set(hiddenIds);
  for (const message of messages) {
    const control = message.control;
    if (control?.type !== 'delete') continue;
    const target = byId.get(control.target);
    if (target && !target.control && target.senderId === message.senderId) deleted.add(control.target);
  }
  return deleted;
}

function derivePrivateGroupView(messages, hiddenIds = []) {
  const byId = new Map(messages.map(message => [message.id, message]));
  const deleted = privateGroupDeletedIds(messages, hiddenIds);
  const reactions = new Map();
  for (const message of messages) {
    const control = message.control; if (!control) continue;
    const target = byId.get(control.target);
    if (!target || target.control) continue;
    if (control.type === 'reaction') {
      if (!reactions.has(control.target)) reactions.set(control.target, new Map());
      if (control.emoji) reactions.get(control.target).set(message.senderId, control.emoji);
      else reactions.get(control.target).delete(message.senderId);
    }
  }
  return { visible:messages.filter(message => !message.control && !deleted.has(message.id))
    .sort((left, right) => (Number(left.createdAt) || 0) - (Number(right.createdAt) || 0)), reactions };
}

function applyPrivateGroupEdits(group) {
  const byId = new Map((group.messages || []).filter(message => !message.control).map(message => [message.id, message]));
  for (const message of group.messages || []) {
    if (message.control?.type !== 'edit') continue;
    const target = byId.get(message.control.target);
    if (!target || target.senderId !== message.senderId || groupMessageKind(target) !== 'text') continue;
    if (Number(message.createdAt) <= Number(target.editedAt || 0)) continue;
    target.text = message.control.text;
    target.editedAt = Number(message.createdAt) || Date.now();
  }
}

function groupReactionChipsHtml(reactionMap, myId) {
  if (!reactionMap?.size) return '';
  const counts = new Map(); let mine = null;
  for (const [sender, emoji] of reactionMap) {
    counts.set(emoji, (counts.get(emoji) || 0) + 1);
    if (sender === myId) mine = emoji;
  }
  return `<div class="group-reactions">${[...counts].map(([emoji, count]) =>
    `<span class="msg-reaction-badge${emoji === mine ? ' mine' : ''}">${emoji}${count > 1 ? `<small>${count}</small>` : ''}</span>`).join('')}</div>`;
}

function privateGroupRowHtml(group, message, reactions, state) {
    if (message.captureEvent) {
      const actor = message.senderId === state?.accountId ? 'You' : groupMemberLabel(group, message.senderId);
      return `<div class="sys-msg" data-group-msg-id="${escHtml(message.id)}">${escHtml(captureEventText(message.captureEvent, actor))}</div>`;
    }
    let content;
    const kind = groupMessageKind(message);
    // Same long-press action row as a direct conversation. Hidden, blocked or
    // unreadable content only offers Select and Delete.
    let usable = true;
    if (message.attachmentState === 'loading') {
      content = ATTACHMENT_LOADING_HTML; usable = false;
    } else if (message.attachmentState === 'unavailable') {
      content = attachmentUnavailableHtml({ unavailableReason:message.unavailableReason }); usable = false;
    } else if (message.attachment?.type === 'group-album') {
      content = `<div class="msg-media-wrap${message.nativeMediaPreview ? ' native-media-preview' : ''}">${privateGroupAlbumGridHtml(message)}</div>`;
      if (message.pending) content = `<div class="msg-upload-pending">${content}${attachmentUploadAnimationHtml()}</div>`;
      if (message.attachment.caption) content += `<div class="group-message-text">${linkifyHtml(message.attachment.caption)}</div>`;
    } else if (message.attachment?.type === 'group-image') {
      // Same photo markup and in-app viewer as direct conversations: tapping
      // opens viewImage(), and saving is an explicit action inside it.
      const safeSrc = safeImageDataUri(message.attachment.mime, message.attachment.data);
      content = safeSrc
        ? `<div class="msg-media-wrap${message.nativeMediaPreview ? ' native-media-preview' : ''}"><img class="msg-image" src="${safeSrc}" alt="${escHtml(message.attachment.name || 'Group photo')}" onclick="openPrivateGroupImage('${escHtml(message.id)}')" oncontextmenu="return false" draggable="false"/></div>`
        : MEDIA_BLOCKED_HTML;
      usable = !!safeSrc;
      if (message.pending) content = `<div class="msg-upload-pending">${content}${attachmentUploadAnimationHtml()}</div>`;
      if (message.attachment.caption && usable) content += `<div class="group-message-text">${linkifyHtml(message.attachment.caption)}</div>`;
    } else if (message.attachment?.type === 'group-voice') {
      const mime = /^audio\/[a-z0-9.+-]+(?:;codecs=[a-z0-9.+-]+)?$/i.test(message.attachment.mime) ? message.attachment.mime : 'audio/webm';
      const transcript = message.senderId === state?.accountId ? '' : voiceTranscriptControlsHtml(
        `group:${group.id}:${message.id}`,
        `requestPrivateGroupVoiceTranscript('${escHtml(message.id)}')`
      );
      content = `<div class="voice-note-shell"><div class="group-voice-player"><audio class="group-message-attachment" controls preload="metadata" onplay="prepareVoiceNotePlayback()" src="data:${mime};base64,${escHtml(message.attachment.data)}"></audio><button type="button" class="voice-rate-btn" aria-label="Playback speed 1 times" title="Playback speed" onclick="event.stopPropagation();cycleInlineVoicePlaybackRate(this)">1×</button></div>${transcript}</div>`;
    } else if (message.attachment?.type === 'group-file') {
      // Same cards as direct conversations: a first-page preview card for
      // PDFs, the plain file card (.msg-file) for everything else.
      const isVideo = String(message.attachment.mime || '').startsWith('video/');
      const card = isVideo
        ? buildVideoAttachmentHtml({ id:message.id, name:message.attachment.name, thumb:message.attachment.videoThumb, pending:!!message.pending, group:true })
        : VaultlixContacts.isVCard(message.attachment.mime, message.attachment.name)
        ? VaultlixContacts.render(message.attachment.data, message.id, 'group')
        : isPdfAttachment(message.attachment.mime, message.attachment.name)
        ? privateGroupPdfCardHtml(message)
        : `<div class="msg-file" onclick="openPrivateGroupAttachment('${escHtml(message.id)}')" oncontextmenu="return false">
        <svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
        <span>${escHtml(message.attachment.name || 'Attachment')}</span>
      </div>`;
      content = `<div class="msg-media-wrap">${message.pending && !isVideo
        ? `<div class="msg-upload-pending">${card}${attachmentUploadAnimationHtml()}</div>`
        : card}</div>`;
    } else if (message.gif?.type === 'group-gif' && safeKlipyMediaUrl(message.gif.url)) {
      content = `<div class="group-message-attachment"><img src="${escHtml(message.gif.url)}" alt="${escHtml(message.gif.title || 'GIF')}" loading="lazy"></div>`;
    } else {
      content = `<div class="group-message-text">${linkifyHtml(message.text)}</div>`;
      usable = !message.unavailable && typeof message.text === 'string' && !!message.text.trim();
    }
    const mine = message.senderId === state?.accountId;
    const quote = message.reply
      ? `<div class="msg-reply-quote group-reply-quote" data-reply-to="${escHtml(message.reply.id)}"><strong>${escHtml(message.reply.name || 'Member')}</strong> ${escHtml(message.reply.kind === 'text' ? message.reply.text : `${{ image:'📷', voice:'🎤', gif:'GIF', file:'📎' }[message.reply.kind] || ''} ${message.reply.text || ''}`)}</div>` : '';
    return `<div class="group-msg${mine ? ' mine' : ''}" data-group-msg-id="${escHtml(message.id)}" data-usable="${usable ? '1' : '0'}"><div class="group-message${mine ? ' mine' : ''}${message.attachment || message.gif || message.attachmentState ? ' has-attachment' : ''}"><div class="group-message-name">${escHtml(groupMemberLabel(group, message.senderId))}</div>${quote}${content}${groupReactionChipsHtml(reactions.get(message.id), state?.accountId)}<div class="group-message-time" title="${escHtml(formatFullDateTime(message.createdAt))}">${message.editedAt ? '<span class="msg-edited">Edited</span> · ' : ''}${escHtml(new Date(message.createdAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}))}</div></div></div>`;
}

function privateGroupAlbumGridHtml(message) {
  const items = Array.isArray(message?.attachment?.items) ? message.attachment.items : [];
  const visibleCount = Math.min(items.length, 4);
  const remaining = Math.max(0, items.length - visibleCount);
  const tiles = items.slice(0, visibleCount).map((item, index) => {
    const safeSrc = safeImageDataUri(item.mime, item.data);
    const image = safeSrc
      ? `<img class="msg-image" src="${safeSrc}" alt="" loading="lazy" decoding="async" draggable="false"/>`
      : MEDIA_BLOCKED_HTML;
    const more = index === visibleCount - 1 && remaining ? `<div class="msg-album-more">+${remaining}</div>` : '';
    return `<div class="msg-album-tile" onclick="openPrivateGroupAlbumItem('${escHtml(message.id)}',${index})" oncontextmenu="return false">${image}${more}</div>`;
  }).join('');
  return `<div class="msg-album-grid msg-album-grid-${visibleCount}">${tiles}</div>`;
}

function openPrivateGroupAlbumItem(messageId, index) {
  const message = privateGroupMessageById(messageId);
  const item = message?.attachment?.items?.[Number(index)];
  const image = safeImageDataUri(item?.mime, item?.data);
  if (!image) { toast('This photo is unavailable'); return; }
  viewImage(image);
}

function requestPrivateGroupVoiceTranscript(messageId) {
  const group = privateGroups.get(activePrivateGroupId);
  const message = group?.messages?.find(candidate => candidate.id === messageId);
  if (!group || !message || message.senderId === loadAccountState()?.accountId || message.attachment?.type !== 'group-voice') return;
  requestVoiceTranscript(`group:${group.id}:${message.id}`, message.attachment.mime, message.attachment.data);
}

function renderPrivateGroupMessages(group, { keepDistanceFromBottom = null } = {}) {
  const body = document.getElementById('group-chat-body'); if (!body) return;
  const layoutCode = privateGroupCacheCode(group.id);
  captureConversationViewport(body, layoutCode);
  const state = loadAccountState();
  if (!hasPrivateGroupKeys(group)) {
    body.innerHTML = '<div class="group-chat-empty">This device does not have the encryption key for this group.<br>Your messages are safe and unchanged for the other members. Reopen Vaultlix to try restoring the key from your encrypted backup.</div>';
    return;
  }
  if (!group.historyHydrated) {
    body.innerHTML = '<div class="group-history-skeleton" role="status" aria-label="Opening conversation"></div>';
    return;
  }
  const deleted = privateGroupDeletedIds(group.messages || [], group.hiddenIds || []);
  if (deleted.size) {
    const previousHidden = new Set(group.hiddenIds || []);
    const newlyDeleted = [...deleted].some(id => !previousHidden.has(id));
    group.hiddenIds = [...new Set([...(group.hiddenIds || []), ...deleted])];
    scrubDeletedGroupMessages(group, deleted);
    if (newlyDeleted) savePrivateGroupSessions();
  }
  const { visible, reactions } = derivePrivateGroupView(group.messages || [], group.hiddenIds || []);
  if (!visible.length) { body.innerHTML = '<div class="group-chat-empty">This private group is ready.<br>Send the first encrypted message.</div>'; return; }
  let previousDay = '';
  const earlier = privateGroupCanLoadEarlier(group)
    ? '<div class="load-earlier"><button type="button" class="load-earlier-btn" onclick="loadEarlierPrivateGroupMessages()">Load earlier messages</button></div>' : '';
  body.innerHTML = earlier + visible.map(message => {
    const day = dayKey(message.createdAt);
    const separator = day !== previousDay ? daySeparatorHtml(message.createdAt) : '';
    previousDay = day;
    return separator + privateGroupRowHtml(group, message, reactions, state);
  }).join('');
  for (const row of body.querySelectorAll('[data-group-msg-id]')) { wirePrivateGroupMessage(row); wirePrivateGroupAttachmentRetry(row, group); }
  if (groupSelectMode) refreshPrivateGroupSelection();
  // Older messages added above the reader must not move what they are looking at.
  applyConversationMediaLayout(body, layoutCode);
  body.scrollTop = typeof keepDistanceFromBottom === 'number'
    ? Math.max(0, body.scrollHeight - body.clientHeight - keepDistanceFromBottom) : body.scrollHeight;
  if (keepDistanceFromBottom === null) restoreConversationViewport(body, layoutCode);
  fillPrivateGroupPdfPreviews(group.id);
  schedulePrivateGroupAttachmentLoads(body, group);
}

// Long-press anywhere on a message selects it, exactly like a direct
// conversation. In selection mode a tap ticks or unticks a message; outside it a
// tap on plain text does nothing (photos, videos and files open as usual).
function wirePrivateGroupMessage(row) {
  const id = row.dataset.groupMsgId;
  const card = row.querySelector('.group-message');
  // Screenshot and screen-recording notices are system rows, not selectable
  // message bubbles. Trying to wire bubble gestures to their missing card used
  // to throw and prevent an otherwise healthy encrypted group from opening.
  if (!card) return;
  attachLongPress(card, id, () => { if (groupSelectMode) togglePrivateGroupSelection(id); else enterPrivateGroupSelectMode(id); });
  row.addEventListener('click', event => {
    if (groupSelectMode) { event.preventDefault(); event.stopPropagation(); togglePrivateGroupSelection(id); }
  }, true);
  const quote = row.querySelector('[data-reply-to]');
  if (quote) quote.onclick = event => { if (!groupSelectMode) { event.stopPropagation(); jumpToPrivateGroupMessage(quote.dataset.replyTo); } };
  // Swipe a message to the right to reply, as in a direct conversation (attachSwipeToReply lives in index.html).
  if (card && privateGroupMessageById(id)) {
    attachSwipeToReply(card, () => { if (!groupSelectMode) startPrivateGroupReply(id); }, () => groupSelectMode);
  }
}

function jumpToPrivateGroupMessage(id) {
  const target = document.querySelector(`#group-chat-body [data-group-msg-id="${CSS.escape(id)}"]`);
  if (!target) { toast('That message is no longer on this device'); return; }
  target.scrollIntoView({ block:'center', behavior:'smooth' });
  target.classList.add('flash');
  setTimeout(() => target.classList.remove('flash'), 1200);
}

function privateGroupMessageById(messageId) {
  return privateGroups.get(activePrivateGroupId)?.messages?.find(message => message.id === messageId) || null;
}

function privateGroupTextById(messageId) {
  const text = privateGroupMessageById(messageId)?.text;
  return typeof text === 'string' && text.trim() ? text : null;
}

async function copyPrivateGroupText(messageId) {
  closeAllMsgActions();
  const text = privateGroupTextById(messageId); if (!text) return;
  try { await navigator.clipboard.writeText(text); toast('Copied'); }
  catch (_) { toast('Press and hold the message to copy it'); }
}

// Forward a group message into a one-to-one conversation. Text is already
// decrypted on this device and is sent again under the chosen conversation's
// own key through the ordinary send route; photos and files do the same.
// The record shape showForwardAttachmentPicker/forwardAttachmentToRoom expect,
// for a group message. Text and forwardable attachments are sent into another
// Vaultlix conversation as before; a voice note is never forwarded that way,
// but still comes back as a { kind:'voice' } record, because
// showForwardAttachmentPicker also offers a single voice note through "Share
// to another app" (see shareMessageRecord). null if it can't be shared at all.
function groupMessageToForwardRec(messageId) {
  const message = privateGroupMessageById(messageId); if (!message) return null;
  if (groupMessageKind(message) === 'text') {
    const text = privateGroupTextById(messageId);
    return text ? { kind:'text', text } : null;
  }
  if (message.attachment?.type === 'group-album') {
    const items = message.attachment.items;
    if (!Array.isArray(items) || !items.length || !items.every(item => safeImageDataUri(item.mime, item.data))) return null;
    return { kind:'album', caption:message.attachment.caption || '', images:items.map(item => ({ fileName:item.name || 'vaultlix-image.jpg',
      mime:item.mime, base64:item.data, kind:'image', imagePreview:item.imagePreview || null })) };
  }
  const found = privateGroupAttachmentById(messageId); if (!found) return null;
  const { attachment, mime } = found;
  if (attachment.type === 'group-voice') return { kind:'voice', mime, base64:attachment.data };
  const isImage = attachment.type === 'group-image';
  if (isImage ? !safeImageDataUri(mime, attachment.data) : !isValidMediaBase64(attachment.data)) return null;
  const thumbnail = safeImageDataUri('image/jpeg', attachment.pdfPreview) ? attachment.pdfPreview : null;
  return {
    kind:'file', fileName:attachment.name || (isImage ? 'vaultlix-image' : 'vaultlix-file'), mime, base64:attachment.data,
    isImage, pdfPreview:thumbnail, videoThumb:safeImageDataUri('image/jpeg', attachment.videoThumb) ? attachment.videoThumb : null,
    pageCount:Number(attachment.pageCount) || 0, viewOnce:false, caption:attachment.caption || '',
  };
}

// Use the destination explicitly: forwarding must not switch the visible group
// or borrow its key, composer, reply state, or draft.
async function forwardAttachmentToPrivateGroup(groupId, rec) {
  const state = loadAccountState();
  const group = privateGroups.get(groupId);
  const key = group?.keys?.[group.keyVersion];
  if (!state || !key || group.requiresRekey || rec.viewOnce
      || !group.members?.some(member => member.accountId === state.accountId && member.active !== false)) return false;
  if (rec.kind === 'text') {
    const messageId = newMsgId();
    const ciphertext = await encryptPrivateGroupValue(key, rec.text);
    const result = await api('/api/groups/send', { accountId:state.accountId, sessionToken:state.sessionToken,
      groupId:group.id, messageId, ciphertext });
    if (result.error) return false;
    group.messages = [...(group.messages || []), { id:messageId, senderId:state.accountId, text:rec.text,
      createdAt:result.createdAt, keyVersion:result.keyVersion }];
    group.updatedAt = result.createdAt;
    if (group.id === activePrivateGroupId) renderPrivateGroupMessages(group);
    renderVaultList();
    return true;
  }
  if (!['file', 'album'].includes(rec.kind)) return false;
  const itemPayload = item => ({ name:item.fileName || 'Vaultlix attachment', mime:item.mime || 'application/octet-stream',
    size:Math.ceil((item.base64?.length || 0) * 3 / 4), data:item.base64,
    ...(item.videoThumb ? { videoThumb:item.videoThumb } : {}),
    ...(item.imagePreview ? { imagePreview:item.imagePreview } : {}),
    ...(item.pdfPreview ? { pdfPreview:item.pdfPreview, pageCount:item.pageCount || 0 } : {}) });
  const payload = rec.kind === 'album'
    ? { type:'group-album', items:rec.images.map(item => itemPayload({ ...item, mime:item.mime || 'image/jpeg' })) }
    : { type:rec.isImage ? 'group-image' : 'group-file', ...itemPayload(rec) };
  if (rec.caption) payload.caption=String(rec.caption).slice(0,2000);
  await sendPrivateGroupAttachment(payload, undefined, group.id);
  return true;
}

function forwardPrivateGroupMessage(messageId) {
  closeAllMsgActions();
  const rec = groupMessageToForwardRec(messageId);
  if (!rec) { toast('Could not forward this message'); return; }
  showForwardAttachmentPicker(rec, { includeActiveRoom:true, sourceGroupId:activePrivateGroupId });
}
function forwardPrivateGroupMessages(messageIds) {
  closeAllMsgActions();
  const recs = messageIds.map(groupMessageToForwardRec).filter(Boolean);
  if (!recs.length) { toast('Nothing here can be forwarded'); return; }
  showForwardAttachmentPicker(recs, { includeActiveRoom:true, sourceGroupId:activePrivateGroupId });
}

// ---- reply ------------------------------------------------------------------
function startPrivateGroupReply(messageId) {
  cancelPrivateGroupReply();
  closeAllMsgActions();
  const group = privateGroups.get(activePrivateGroupId); const message = privateGroupMessageById(messageId);
  if (!group || !message) return;
  groupReplyTo = sanitizeGroupReply({ id:message.id, kind:groupMessageKind(message),
    name:groupMemberLabel(group, message.senderId), text:groupMessagePreview(message) });
  const bar = document.getElementById('group-reply-preview'); if (!bar || !groupReplyTo) return;
  bar.querySelector('.group-reply-name').textContent = groupReplyTo.name || 'Member';
  bar.querySelector('.group-reply-snippet').textContent = groupReplyTo.text || '';
  bar.classList.add('show');
  document.getElementById('group-message-input')?.focus();
}

function cancelPrivateGroupReply() {
  const wasEditing = !!groupEditingMessage;
  groupEditingMessage = null;
  groupReplyTo = null;
  document.getElementById('group-reply-preview')?.classList.remove('show');
  if (wasEditing) {
    const input = document.getElementById('group-message-input');
    if (input) { input.value = ''; updatePrivateGroupComposer(); }
  }
}

function startPrivateGroupMessageEdit(messageId) {
  const group = privateGroups.get(activePrivateGroupId);
  const state = loadAccountState();
  const message = privateGroupMessageById(messageId);
  if (!group || !state || !message || message.senderId !== state.accountId || groupMessageKind(message) !== 'text' ||
      !(Number(message.createdAt) > 0) || Date.now() - Number(message.createdAt) > MESSAGE_EDIT_WINDOW_MS) {
    toast('Messages can only be edited within 30 minutes'); return;
  }
  cancelPrivateGroupReply();
  groupEditingMessage = { groupId:group.id, messageId:message.id, sentAt:Number(message.createdAt) };
  const input = document.getElementById('group-message-input');
  input.value = message.text;
  updatePrivateGroupComposer();
  const bar = document.getElementById('group-reply-preview');
  bar.querySelector('.group-reply-name').textContent = 'Edit message';
  bar.querySelector('.group-reply-snippet').textContent = message.text;
  bar.classList.add('show');
  input.focus({ preventScroll:true });
  input.setSelectionRange(input.value.length, input.value.length);
}

async function submitPrivateGroupMessageEdit(state, group, text) {
  const input = document.getElementById('group-message-input');
  const editing = groupEditingMessage;
  const target = group?.messages?.find(message => message.id === editing?.messageId);
  if (!editing || editing.groupId !== group?.id || !target || target.senderId !== state.accountId ||
      groupMessageKind(target) !== 'text' || Date.now() - Number(target.createdAt) > MESSAGE_EDIT_WINDOW_MS) {
    toast('Messages can only be edited within 30 minutes'); cancelPrivateGroupReply(); return false;
  }
  if (text === target.text) { cancelPrivateGroupReply(); return true; }
  const key = group.keys?.[group.keyVersion];
  if (!key) { toast('Group encryption key is not ready'); return false; }
  const editId = newMsgId();
  input.dataset.sending = '1';
  try {
    const ciphertext = await encryptPrivateGroupValue(key, { type:'group-edit', text });
    const result = await api('/api/groups/edit-message', { accountId:state.accountId, sessionToken:state.sessionToken,
      groupId:group.id, messageId:target.id, editId, ciphertext });
    if (result.error) throw new Error(result.error);
    const control = { id:editId, senderId:state.accountId, ciphertext, kind:'edit', editOf:target.id,
      control:{ type:'edit', target:target.id, text }, createdAt:Number(result.createdAt) || Date.now(), keyVersion:Number(result.keyVersion) || group.keyVersion };
    group.messages = [...(group.messages || []), control];
    applyPrivateGroupEdits(group);
    group.messageCursor = Math.max(Number(group.messageCursor) || 0, control.createdAt);
    await privateGroupHistoryPut(group.id, [control]);
    cancelPrivateGroupReply();
    renderPrivateGroupMessages(group); renderVaultList();
    toast('Message edited');
    return true;
  } catch (error) {
    toast(error.message || 'Message could not be edited');
    return false;
  } finally {
    delete input.dataset.sending;
    input.focus({ preventScroll:true });
  }
}

// ---- reactions and deletes (control messages) --------------------------------
async function sendPrivateGroupControl(payload, control) {
  const state = loadAccountState(); const group = privateGroups.get(activePrivateGroupId);
  const key = group?.keys?.[group?.keyVersion];
  if (!state || !group || !key) throw new Error('Group encryption key is not ready');
  const messageId = newMsgId();
  const ciphertext = await encryptPrivateGroupValue(key, payload);
  const result = await api('/api/groups/send', { accountId:state.accountId, sessionToken:state.sessionToken,
    groupId:group.id, messageId, ciphertext });
  if (result.error) throw new Error(result.error);
  group.messages = [...(group.messages || []), { id:messageId, senderId:state.accountId, control,
    createdAt:result.createdAt, keyVersion:result.keyVersion }];
  group.updatedAt = result.createdAt;
}

async function sendPrivateGroupReaction(messageId, emoji) {
  const group = privateGroups.get(activePrivateGroupId); const state = loadAccountState();
  if (!group || !state || !isSupportedMessageReaction(emoji)) return;
  // Tapping your own current reaction again clears it, as in a direct chat.
  const current = derivePrivateGroupView(group.messages || [], group.hiddenIds || []).reactions.get(messageId)?.get(state.accountId);
  const next = current === emoji ? '' : emoji;
  try {
    await sendPrivateGroupControl({ type:'group-reaction', target:messageId, emoji:next }, { type:'reaction', target:messageId, emoji:next });
    renderPrivateGroupMessages(group);
  } catch (error) { toast(error.message || 'Reaction could not be sent'); }
}

function showPrivateGroupDeleteOptions(ids) {
  const group = privateGroups.get(activePrivateGroupId); const state = loadAccountState();
  if (!group || !state || !ids.length) return;
  const allMine = ids.every(id => privateGroupMessageById(id)?.senderId === state.accountId);
  document.getElementById('group-delete-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'group-delete-overlay';
  overlay.className = 'group-delete-overlay';
  overlay.innerHTML = `<div class="group-delete-card"><div class="group-delete-title">${ids.length > 1 ? `Delete ${ids.length} messages?` : 'Delete this message?'}</div>
    ${allMine ? '<button type="button" class="everyone" data-delete="everyone">Delete for everyone</button>' : ''}
    <button type="button" class="me" data-delete="me">Delete for me</button>
    <button type="button" class="cancel" data-delete="cancel">Cancel</button></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
  overlay.querySelector('[data-delete="cancel"]').onclick = close;
  overlay.querySelector('[data-delete="me"]').onclick = () => { close(); deletePrivateGroupMessages(ids, false); };
  const everyone = overlay.querySelector('[data-delete="everyone"]');
  if (everyone) everyone.onclick = () => { close(); deletePrivateGroupMessages(ids, true); };
}

function scrubDeletedGroupMessages(group, deletedIds) {
  const deleted = new Set(deletedIds);
  if (!deleted.size) return;
  if (group.id === activePrivateGroupId && groupReplyTo && deleted.has(groupReplyTo.id)) cancelPrivateGroupReply();
  const kept = [];
  for (const message of group.messages || []) {
    if (deleted.has(message.id)) {
      // Scrub the object itself too: queued work may still hold a reference.
      for (const field of Object.keys(message)) if (!['id','senderId'].includes(field)) delete message[field];
      message.deleted = true;
      secureNativeDeleteMessage(privateGroupCacheCode(group.id), message.id);
      continue;
    }
    if (message.reply && deleted.has(message.reply.id) && !message.reply.deleted) {
      redactDeletedReply(message.reply);
      delete message.ciphertext;
      secureNativeDeleteMessage(privateGroupCacheCode(group.id), message.id);
    }
    kept.push(message);
  }
  group.messages = kept;
}

async function deletePrivateGroupMessages(ids, forEveryone) {
  const group = privateGroups.get(activePrivateGroupId); if (!group) return;
  exitPrivateGroupSelectMode();
  // Gone from this device straight away either way, as in a direct chat.
  group.hiddenIds = [...new Set([...(group.hiddenIds || []), ...ids])].slice(-PRIVATE_GROUP_HIDDEN_MAX);
  scrubDeletedGroupMessages(group, ids);
  savePrivateGroupSessions(); renderPrivateGroupMessages(group);
  if (!forEveryone) return;
  // Members are told first (an encrypted message that hides it on their devices),
  // then the server is asked to stop holding the message and its attachment.
  const told = [];
  try {
    for (const id of ids) { await sendPrivateGroupControl({ type:'group-delete', target:id }, { type:'delete', target:id }); told.push(id); }
  } catch (error) { toast(error.message || 'Could not delete for everyone'); }
  if (!told.length) return;
  group.pendingServerDeletes = [...new Set([...(group.pendingServerDeletes || []), ...told])];
  savePrivateGroupSessions();
  await flushPrivateGroupServerDeletes(group);
}

// Removes messages deleted for everyone from the server. A failure (offline, a
// server hiccup) leaves them queued, saved with the group, and tried again from
// the poll, so a deletion is never quietly left half done. After a few
// failures it remains pending; an outage is not proof of deletion.
const PRIVATE_GROUP_SERVER_DELETE_RETRY_MS = 30 * 1000;
const PRIVATE_GROUP_SERVER_DELETE_MAX_FAILURES = Infinity; // Never discard an unacknowledged deletion.

async function flushPrivateGroupServerDeletes(group) {
  const state = loadAccountState();
  const ids = (group?.pendingServerDeletes || []).slice(0, 50);
  if (!state || !ids.length || group.flushingServerDeletes) return false;
  group.flushingServerDeletes = true;
  let done = false;
  try {
    const result = await api('/api/groups/delete-message', { accountId:state.accountId, sessionToken:state.sessionToken, groupId:group.id, messageIds:ids });
    // A group that is gone, or a refusal that repeating cannot change, ends the queue.
    done = !result.error || result.status === 404 || result.status === 403 || result.status === 400;
    if (!done) throw new Error(result.error);
  } catch (_) {
    group.serverDeleteFailures = (group.serverDeleteFailures || 0) + 1;
    group.serverDeleteRetryAt = Date.now() + PRIVATE_GROUP_SERVER_DELETE_RETRY_MS;
    // Retry transient failures until the server acknowledges deletion.
    // A retry limit must never silently turn a failed erase into success.
  } finally { group.flushingServerDeletes = false; }
  if (done) {
    const sent = new Set(ids);
    group.pendingServerDeletes = (group.pendingServerDeletes || []).filter(id => !sent.has(id));
    group.serverDeleteFailures = 0; group.serverDeleteRetryAt = 0;
    savePrivateGroupSessions();
  }
  return done;
}

// ---- selection --------------------------------------------------------------
function groupSelectionController() {
  const messageOf = id => privateGroupMessageById(id);
  const rowOf = id => document.querySelector(`#group-chat-body [data-group-msg-id="${CSS.escape(id)}"]`);
  const chosen = () => [...groupSelectedIds].filter(id => messageOf(id));
  const usableRow = id => rowOf(id)?.dataset.usable === '1';
  return {
    kind: 'group',
    reactions: GROUP_REACTIONS,
    state() {
      const ids = chosen();
      const id = ids.length === 1 ? ids[0] : null;
      const message = id ? messageOf(id) : null;
      const kind = message ? groupMessageKind(message) : null;
      const state = loadAccountState();
      const group = privateGroups.get(activePrivateGroupId);
      const mine = !!message && message.senderId === state?.accountId;
      const reactions = group ? derivePrivateGroupView(group.messages || [], group.hiddenIds || []).reactions : new Map();
      return {
        count: groupSelectedIds.size,
        canReply: !!id && usableRow(id),
        // A single voice note opens the same sheet purely for "Share to another
        // app" (see showForwardAttachmentPicker) — voice notes are never
        // forwarded into another Vaultlix conversation.
        canForward: (ids.length > 0 && ids.every(item => usableRow(item) && ['text', 'image', 'file', 'album'].includes(groupMessageKind(messageOf(item)))))
          || (!!id && usableRow(id) && kind === 'voice'),
        canCopy: ids.length > 0 && ids.every(item => usableRow(item) && groupMessageKind(messageOf(item)) === 'text' && privateGroupTextById(item)),
        canSave: !!id && usableRow(id) && ['image', 'file', 'voice'].includes(kind),
        canEdit: !!id && mine && kind === 'text' && Number(message.createdAt) > 0 && Date.now() - Number(message.createdAt) <= MESSAGE_EDIT_WINDOW_MS,
        anchor: id ? rowOf(id)?.querySelector('.group-message') || null : null,
        mine,
        currentReaction: id ? reactions.get(id)?.get(state?.accountId) || null : null,
      };
    },
    cancel: () => exitPrivateGroupSelectMode(),
    retint: () => refreshPrivateGroupSelection(),
    reply() { const id = chosen()[0]; if (!id) return; exitPrivateGroupSelectMode(); startPrivateGroupReply(id); },
    remove: () => deleteSelectedPrivateGroupMessages(),
    forward() { const ids = chosen(); if (!ids.length) return; exitPrivateGroupSelectMode(); forwardPrivateGroupMessages(ids); },
    async copy() {
      const text = chosen().map(id => privateGroupTextById(id)).filter(Boolean).join('\n');
      exitPrivateGroupSelectMode();
      if (!text) return;
      try { await navigator.clipboard.writeText(text); toast('Copied'); } catch (_) { toast('Could not copy'); }
    },
    save() { const id = chosen()[0]; exitPrivateGroupSelectMode(); if (id) savePrivateGroupAttachment(id); },
    edit() { const id = chosen()[0]; exitPrivateGroupSelectMode(); if (id) startPrivateGroupMessageEdit(id); },
    react(emoji) { const id = chosen()[0]; if (!id) return; exitPrivateGroupSelectMode(); sendPrivateGroupReaction(id, emoji); },
  };
}

function enterPrivateGroupSelectMode(firstId) {
  if (groupSelectMode) { togglePrivateGroupSelection(firstId); return; }
  groupSelectMode = true; groupSelectedIds.clear(); if (firstId) groupSelectedIds.add(firstId);
  cancelPrivateGroupReply();
  document.getElementById('group-chat')?.classList.add('selecting');
  showMessageSelection(groupSelectionController(), '#group-chat .group-chat-head');
  refreshPrivateGroupSelection();
}

function exitPrivateGroupSelectMode() {
  const wasSelecting = groupSelectMode;
  groupSelectMode = false; groupSelectedIds.clear();
  document.getElementById('group-chat')?.classList.remove('selecting');
  if (wasSelecting) hideMessageSelection();
  refreshPrivateGroupSelection();
}

function togglePrivateGroupSelection(id) {
  if (groupSelectedIds.has(id)) groupSelectedIds.delete(id); else groupSelectedIds.add(id);
  if (!groupSelectedIds.size) { exitPrivateGroupSelectMode(); return; } // unticking the last one leaves selection
  refreshPrivateGroupSelection();
}

function refreshPrivateGroupSelection() {
  const list = document.getElementById('group-chat-body');
  document.querySelectorAll('#group-chat-body [data-group-msg-id]').forEach(row => {
    tintSelectedRow(row, list, groupSelectMode && groupSelectedIds.has(row.dataset.groupMsgId));
  });
  if (groupSelectMode) refreshMessageSelection();
}

function deleteSelectedPrivateGroupMessages() {
  if (groupSelectedIds.size) showPrivateGroupDeleteOptions([...groupSelectedIds]);
}

// Mirrors the direct-conversation PDF card: first-page thumbnail (or a PDF
// placeholder for files sent before thumbnails existed), page count and size.
// pdfPreview and pageCount come from a peer, so they are validated here.
function privateGroupPdfPreviewHtml(attachment) {
  const thumbnail = safeImageDataUri('image/jpeg', attachment.pdfPreview);
  return thumbnail
    ? `<img src="${thumbnail}" alt="First page of ${escHtml(attachment.name || 'PDF')}" draggable="false"/>`
    : '<span class="msg-pdf-placeholder"><svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>PDF</span>';
}

function privateGroupPdfMeta(attachment) {
  const pages = Number(attachment.pageCount) || 0;
  const pageLabel = pages > 0 && pages < 100000 ? `${pages} page${pages === 1 ? '' : 's'} · ` : '';
  return `${pageLabel}${formatFileSize(Math.ceil(String(attachment.data || '').length * 3 / 4))} · PDF`;
}

function privateGroupPdfCardHtml(message) {
  const attachment = message.attachment;
  const preview = privateGroupPdfPreviewHtml(attachment);
  return `<div class="msg-pdf-card" onclick="openPrivateGroupAttachment('${escHtml(message.id)}')" oncontextmenu="return false">
    <div class="msg-pdf-preview">${preview}</div>
    <div class="msg-pdf-info"><span class="msg-pdf-icon">PDF</span><span class="msg-pdf-copy"><span class="msg-pdf-name">${escHtml(attachment.name || 'Document.pdf')}</span><span class="msg-pdf-meta">${privateGroupPdfMeta(attachment)}</span></span></div>
  </div>`;
}

// PDFs sent before thumbnails existed (or by a client that could not render
// one) arrive without a preview. Render the first page on this device instead,
// one PDF at a time, and patch the card in place so the list does not redraw
// or jump. Failures are remembered so a broken PDF is not retried in a loop.
const privateGroupPdfPreviewFailed = new Set();
let privateGroupPdfPreviewBusy = false;

async function fillPrivateGroupPdfPreviews(groupId) {
  if (privateGroupPdfPreviewBusy) return;
  privateGroupPdfPreviewBusy = true;
  try {
    while (activePrivateGroupId === groupId) {
      const message = privateGroups.get(groupId)?.messages?.find(item => item.attachment?.type === 'group-file'
        && isPdfAttachment(item.attachment.mime, item.attachment.name)
        && !safeImageDataUri('image/jpeg', item.attachment.pdfPreview)
        && !privateGroupPdfPreviewFailed.has(item.id));
      if (!message) break;
      const preview = await createPdfFirstPagePreview(message.attachment.data);
      if (!preview) { privateGroupPdfPreviewFailed.add(message.id); continue; }
      message.attachment.pdfPreview = preview.base64;
      message.attachment.pageCount = preview.pageCount;
      const card = [...document.querySelectorAll('#group-chat-body [data-actionable-id]')]
        .find(row => row.dataset.actionableId === message.id)?.querySelector('.msg-pdf-card');
      if (card) {
        card.querySelector('.msg-pdf-preview').innerHTML = privateGroupPdfPreviewHtml(message.attachment);
        card.querySelector('.msg-pdf-meta').textContent = privateGroupPdfMeta(message.attachment);
      }
    }
  } catch (error) { console.warn('Group PDF previews could not be prepared'); }
  finally { privateGroupPdfPreviewBusy = false; }
}

// The group chat is a full-screen overlay at z-index 10018, so the shared
// viewers (which default to lower z-indexes) must be raised above it.
const PRIVATE_GROUP_VIEWER_Z = 10022;

// What the photo viewer shows about a group photo: who sent it, when, and the
// actions the bars offer.
function privateGroupViewerInfo(group, message) {
  const state = loadAccountState();
  const reactions = derivePrivateGroupView(group.messages || [], group.hiddenIds || []).reactions;
  return {
    title:message.senderId === state?.accountId ? 'You' : groupMemberLabel(group, message.senderId),
    subtitle:describeMessageAge(message.createdAt),
    reactions:GROUP_REACTIONS,
    currentReaction:reactions.get(message.id)?.get(state?.accountId) || null,
    onReact:emoji => sendPrivateGroupReaction(message.id, emoji),
    onReply:() => startPrivateGroupReply(message.id),
    onForward:() => forwardPrivateGroupMessage(message.id),
    caption:message.attachment?.caption || '',
    canEdit:() => derivePrivateGroupView(group.messages || [], group.hiddenIds || []).visible.some(item => item.id === message.id),
  };
}

function openPrivateGroupImage(messageId) {
  if (wasJustLongPressed()) return;
  const group = privateGroups.get(activePrivateGroupId);
  const attachment = group?.messages?.find(message => message.id === messageId)?.attachment;
  const src = attachment ? safeImageDataUri(attachment.mime, attachment.data) : null;
  if (!src) { toast('Could not open photo'); return; }
  const message = privateGroupMessageById(messageId);
  viewImage(src, { zIndex:PRIVATE_GROUP_VIEWER_Z, info:group && message ? privateGroupViewerInfo(group, message) : undefined });
}

async function openPrivateGroupVideo(messageId) {
  if (wasJustLongPressed()) return;
  const group = privateGroups.get(activePrivateGroupId);
  let attachment = group?.messages?.find(message => message.id === messageId)?.attachment;
  if (!attachment?.data && attachment?.previewOnly) {
    const restored = await loadPrivateGroupAttachment(group.id, messageId).catch(() => null);
    attachment = restored?.attachment || group.messages.find(message => message.id === messageId)?.attachment;
  }
  if (!attachment?.data || !String(attachment.mime || '').startsWith('video/')) { toast('Could not open video'); return; }
  openVideoAttachmentViewer(attachment.mime, attachment.data, attachment.name || 'Video');
}

// Mirrors handleFileTap in direct conversations: PDFs open in the in-app
// preview, every other file is saved through downloadDataUri.
function openPrivateGroupAttachment(messageId) {
  if (wasJustLongPressed()) return;
  const group = privateGroups.get(activePrivateGroupId);
  const attachment = group?.messages?.find(message => message.id === messageId)?.attachment;
  if (!attachment?.data) return;
  const mime = /^[a-z]+\/[a-z0-9.+-]+(?:;codecs=[a-z0-9.+-]+)?$/i.test(attachment.mime) ? attachment.mime : 'application/octet-stream';
  if (VaultlixContacts.isVCard(mime, attachment.name)) return;
  if (isPdfAttachment(mime, attachment.name)) {
    const thumbnail = safeImageDataUri('image/jpeg', attachment.pdfPreview) ? attachment.pdfPreview : null;
    openPdfPreview({ mime, base64:attachment.data, fileName:attachment.name || 'Document.pdf', pdfPreview:thumbnail, pageCount:Number(attachment.pageCount) || 0 });
    const overlay = document.getElementById('pdf-preview-overlay');
    if (overlay) overlay.style.zIndex = String(PRIVATE_GROUP_VIEWER_Z);
    return;
  }
  downloadDataUri(`data:${mime};base64,${attachment.data}`, attachment.name || 'Vaultlix attachment');
}

function privateGroupAttachmentById(messageId) {
  const group = privateGroups.get(activePrivateGroupId);
  const attachment = group?.messages?.find(message => message.id === messageId)?.attachment;
  if (!attachment?.data || !['group-image', 'group-file', 'group-voice'].includes(attachment.type)) return null;
  const mime = /^[a-z]+\/[a-z0-9.+-]+(?:;codecs=[a-z0-9.+-]+)?$/i.test(attachment.mime) ? attachment.mime : 'application/octet-stream';
  return { attachment, mime };
}

// The "Save" action in the long-press row, same as direct conversations.
function savePrivateGroupAttachment(messageId) {
  closeAllMsgActions();
  const found = privateGroupAttachmentById(messageId); if (!found) return;
  const { attachment, mime } = found;
  const voiceExt = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
  const fallbackName = attachment.type === 'group-image' ? 'vaultlix-image'
    : (attachment.type === 'group-voice' ? `voice-note.${voiceExt}` : 'Vaultlix attachment');
  downloadDataUri(`data:${mime};base64,${attachment.data}`, attachment.name || fallbackName);
}


// Forward reuses the direct-conversation picker and send path, exactly as a
// forwarded 1:1 attachment does: the already-decrypted file stays on this
// device, is re-encrypted with the chosen conversation's own key, and is sent
// through the ordinary /api/send route. includeActiveRoom is needed because a
// group is not one of the direct rooms, so no room is "the current one" here.
// (See forwardPrivateGroupMessage/forwardPrivateGroupMessages above, which
// build the record through groupMessageToForwardRec.)

// Reads everything that is not an attachment. An attachment message comes back
// as { pending } so the caller can decide whether it is worth downloading.
async function decodePrivateGroupEnvelope(group, message) {
  const plaintext = await decryptPrivateGroupValue(group.keys?.[message.keyVersion], message.ciphertext);
  let metadata = null;
  try { metadata = JSON.parse(plaintext); } catch (_) {}
  if (metadata?.type === 'group-capture-event' && ['screenshot','screen-recording'].includes(metadata.event)) {
    return { decoded:{ ...message, captureEvent:metadata.event } };
  }
  if (metadata?.type === 'group-gif' && safeKlipyMediaUrl(metadata.url)) return { decoded:{ ...message, gif:metadata } };
  // Replies, reactions and deletes ride inside the same encrypted message
  // stream. Everything here comes from another member, so each field is
  // checked and trimmed before it is ever shown.
  if (metadata?.type === 'group-text' && typeof metadata.text === 'string') {
    return { decoded:{ ...message, text:metadata.text, reply:sanitizeGroupReply(metadata.reply) } };
  }
  if (metadata?.type === 'group-edit' && typeof metadata.text === 'string' && message.kind === 'edit' && message.editOf) {
    const text = metadata.text.trim();
    if (!text) throw new Error('Invalid group edit');
    return { decoded:{ ...message, control:{ type:'edit', target:message.editOf, text } } };
  }
  if (metadata?.type === 'group-reaction' && typeof metadata.target === 'string' && metadata.target.length <= 96) {
    const emoji = isSupportedMessageReaction(metadata.emoji) ? metadata.emoji : '';
    return { decoded:{ ...message, control:{ type:'reaction', target:metadata.target, emoji } } };
  }
  if (metadata?.type === 'group-delete' && typeof metadata.target === 'string' && metadata.target.length <= 96) {
    return { decoded:{ ...message, control:{ type:'delete', target:metadata.target } } };
  }
  if (metadata?.type !== 'group-attachment' || !metadata.attachmentId) return { decoded:{ ...message, text:plaintext } };
  return { pending:{ message, attachmentId:metadata.attachmentId } };
}

async function decodePrivateGroupAttachment(group, state, message, attachmentId, options = {}) {
  const encryptedPayload = options.localCiphertext || await downloadPrivateGroupAttachment(state, group, attachmentId, message.id, options);
  let payload;
  try {
    payload = JSON.parse(await decryptPrivateGroupValue(group.keys?.[message.keyVersion], encryptedPayload));
    const validAlbum = payload?.type === 'group-album'
      && Array.isArray(payload.items) && payload.items.length >= 2 && payload.items.length <= 10
      && payload.items.every(item => /^image\/[a-z0-9.+-]+$/i.test(String(item?.mime || ''))
        && typeof item?.data === 'string' && isValidMediaBase64(item.data))
      && payload.items.reduce((size, item) => size + item.data.length, 0) <= 36 * 1024 * 1024;
    const validSingle = ['group-image','group-file','group-voice'].includes(payload?.type)
      && typeof payload.data === 'string' && payload.data.length <= 72 * 1024 * 1024;
    if (!validAlbum && !validSingle) {
      throw new Error('Invalid group attachment');
    }
  } catch (error) {
    // Downloaded fine but unreadable: trying again would only fail the same way.
    error.corrupt = true;
    throw error;
  }
  if (payload.type === 'group-file') {
    payload.videoThumb = String(payload.mime || '').startsWith('video/') && safeImageDataUri('image/jpeg', payload.videoThumb)
      ? payload.videoThumb : null;
  }
  payload.caption = typeof payload.caption === 'string' ? payload.caption.slice(0, 2000) : '';
  return { ...message, attachmentId, attachment:payload };
}

async function decodePrivateGroupMessage(group, state, message) {
  const { decoded, pending } = await decodePrivateGroupEnvelope(group, message);
  return decoded || decodePrivateGroupAttachment(group, state, pending.message, pending.attachmentId);
}

// Reads a batch of server messages. An attachment that was deleted, for
// everyone or just here, is dropped and never fetched or saved again.
async function decodePrivateGroupBatch(group, state, messages) {
  const decoded = [], pending = [];
  for (const message of messages) {
    try {
      const result = await decodePrivateGroupEnvelope(group, message);
      if (result.pending) pending.push(result.pending); else decoded.push(result.decoded);
    } catch (_) {
      if (message.kind === 'edit') decoded.push({ ...message, control:{ type:'invalid' } });
      else decoded.push({ ...message, text:'Encrypted message unavailable on this device.', unavailable:true });
    }
  }
  const stubs = [...(group.messages || []), ...decoded, ...pending.map(item => ({ id:item.message.id, senderId:item.message.senderId }))];
  const deleted = privateGroupDeletedIds(stubs, group.hiddenIds || []);
  // Take deleted messages off the device, but only ones this batch is about:
  // the stored copy of something deleted earlier is already gone.
  const touched = new Set([...decoded.map(item => item.id), ...pending.map(item => item.message.id),
    ...decoded.filter(item => item.control?.type === 'delete').map(item => item.control.target)]);
  for (const id of deleted) if (touched.has(id)) historyStoreDelete(privateGroupCacheCode(group.id), id);
  // An attachment is only a placeholder until it scrolls into view; its download
  // (or saved copy) is read then, by loadPrivateGroupAttachment.
  for (const item of pending) {
    if (!deleted.has(item.message.id)) decoded.push({ ...item.message, attachmentId:item.attachmentId, attachmentState:'loading' });
  }
  group.hiddenIds = [...new Set([...(group.hiddenIds || []), ...deleted])];
  scrubDeletedGroupMessages(group, deleted);
  const batch = { id:group.id, messages:decoded };
  scrubDeletedGroupMessages(batch, deleted);
  return batch.messages;
}

// ---- attachments load as they scroll into view --------------------------------
// Like a direct chat: a photo, video or file is a placeholder until it is near
// the screen. Then it is read from this device if saved there, downloaded
// otherwise, and swapped in place without moving the reader.
const privateGroupLoadQueue = [];
const privateGroupLoadKeys = new Set();
let privateGroupLoadsRunning = 0;
let privateGroupLoadObserver = null;

function queuePrivateGroupAttachmentLoad(groupId, messageId, priority = 0) {
  const key = `${groupId}:${messageId}`;
  if (privateGroupLoadKeys.has(key)) {
    const waiting = privateGroupLoadQueue.find(job => job.key === key);
    if (waiting) waiting.priority = Math.max(waiting.priority || 0, priority);
    return;
  }
  privateGroupLoadKeys.add(key);
  privateGroupLoadQueue.push({ groupId, messageId, key, priority });
  pumpPrivateGroupAttachmentLoads();
}

function pumpPrivateGroupAttachmentLoads() {
  while (privateGroupLoadsRunning < ATTACHMENT_LOAD_CONCURRENCY && privateGroupLoadQueue.length) {
    let index = privateGroupLoadQueue.length - 1;
    for (let i = index - 1; i >= 0; i--)
      if ((privateGroupLoadQueue[i].priority || 0) > (privateGroupLoadQueue[index].priority || 0)) index = i;
    const job = privateGroupLoadQueue.splice(index, 1)[0];
    privateGroupLoadsRunning++;
    loadPrivateGroupAttachment(job.groupId, job.messageId).catch(() => {}).finally(() => {
      privateGroupLoadsRunning--;
      privateGroupLoadKeys.delete(job.key);
      pumpPrivateGroupAttachmentLoads();
    });
  }
}

async function loadPrivateGroupAttachment(groupId, messageId) {
  const state = loadAccountState(); const group = privateGroups.get(groupId);
  const current = group?.messages?.find(message => message.id === messageId);
  if (!state || !current?.attachmentState || !current.attachmentId || current.attachmentLoading) return null;
  current.attachmentLoading = true;
  const { attachmentState, attachmentLoading, unavailableReason, autoRetries, ...clean } = current;
  let next;
  const showProgress = (received, total) => {
    const node = document.querySelector(`#group-chat-body [data-group-msg-id="${CSS.escape(messageId)}"] .attachment-loading`);
    if (node && total > 0) node.textContent = `Downloading… ${Math.min(99, Math.round(received / total * 100))}%`;
  };
  try {
    next = await decodePrivateGroupAttachment(group, state, clean, current.attachmentId, { onProgress:showProgress });
  } catch (error) {
    if (current.nativeMediaPreview) { current.attachmentLoading = false; return null; }
    next = { ...clean, attachmentState:'unavailable', unavailableReason:error?.corrupt ? 'failed' : attachmentFailureReason(error),
      autoRetries:error?.corrupt ? ATTACHMENT_AUTO_RETRIES : (autoRetries || 0) };
  } finally { current.attachmentLoading = false; }
  const index = group.messages.indexOf(current);
  if (index < 0) return null; // deleted or replaced meanwhile
  group.messages[index] = next;
  queuePrivateGroupNativePreview(group, next);
  if (group.id === activePrivateGroupId) replacePrivateGroupRow(group, next);
  return next;
}

// Swaps one drawn message for its new content without touching the rest of the
// chat or moving the reader's place.
async function replacePrivateGroupRow(group, message) {
  const body = document.getElementById('group-chat-body');
  const old = body?.querySelector(`[data-group-msg-id="${CSS.escape(message.id)}"]`);
  if (!old) return;
  const state = loadAccountState();
  const { reactions } = derivePrivateGroupView(group.messages || [], group.hiddenIds || []);
  const holder = document.createElement('div');
  holder.innerHTML = privateGroupRowHtml(group, message, reactions, state);
  const row = holder.firstElementChild;
  if (!row) return;
  applyConversationMediaLayout(row, privateGroupCacheCode(group.id));
  if (!await decodeReplacementImages(row) || !old.isConnected || group.id !== activePrivateGroupId
      || !group.messages.includes(message)) return;
  const previousTop = body.scrollTop;
  const wasAtBottom = body.scrollHeight - previousTop - body.clientHeight <= 96;
  const oldRect = old.getBoundingClientRect();
  const oldAbove = oldRect.bottom <= body.getBoundingClientRect().top;
  old.replaceWith(row);
  wirePrivateGroupMessage(row);
  wirePrivateGroupAttachmentRetry(row, group);
  if (groupSelectMode) refreshPrivateGroupSelection();
  fillPrivateGroupPdfPreviews(group.id);
  if (wasAtBottom) body.scrollTop = body.scrollHeight;
  else if (oldAbove) body.scrollTop = previousTop + (row.getBoundingClientRect().height - oldRect.height);
}

function wirePrivateGroupAttachmentRetry(row, group) {
  const retry = row.querySelector('.attachment-retry');
  if (!retry) return;
  const id = row.dataset.groupMsgId;
  const run = event => {
    if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault(); event.stopPropagation();
    if (groupSelectMode) return;
    const message = group.messages.find(item => item.id === id);
    if (!message || message.attachmentState !== 'unavailable') return;
    message.attachmentState = 'loading'; message.autoRetries = 0;
    replacePrivateGroupRow(group, message);
    queuePrivateGroupAttachmentLoad(group.id, id);
  };
  retry.addEventListener('click', run);
  retry.addEventListener('keydown', run);
}

function schedulePrivateGroupAttachmentLoads(body, group) {
  if (privateGroupLoadObserver) privateGroupLoadObserver.disconnect();
  const placeholders = [...body.querySelectorAll('.group-msg .attachment-loading, .group-msg .native-media-preview')];
  const request = (node, priority = 2) => {
    const id = node.closest('.group-msg')?.dataset.groupMsgId;
    if (id) queuePrivateGroupAttachmentLoad(group.id, id, priority);
  };
  scheduleViewportMedia(body, { selector:'.group-msg .attachment-loading, .group-msg .native-media-preview',
    active:() => group.id === activePrivateGroupId && document.getElementById('group-chat')?.classList.contains('open'), request,
    cancelPending:() => {
      for (let i = privateGroupLoadQueue.length - 1; i >= 0; i--) if (privateGroupLoadQueue[i].groupId === group.id) {
        privateGroupLoadKeys.delete(privateGroupLoadQueue[i].key); privateGroupLoadQueue.splice(i, 1);
      }
    } });
  if (!placeholders.length || !('IntersectionObserver' in window)) return;
  privateGroupLoadObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      privateGroupLoadObserver.unobserve(entry.target);
      request(entry.target, 2);
    }
  }, { root:body, rootMargin:'0px' });
  placeholders.forEach(node => privateGroupLoadObserver.observe(node));
}

// The connection is back or the app is open again: try transient failures once more.
function retryTransientPrivateGroupAttachments(group) {
  if (!group) return;
  for (const message of group.messages || []) {
    if (message.attachmentState !== 'unavailable' || !ATTACHMENT_TRANSIENT_REASONS.has(message.unavailableReason)) continue;
    if ((message.autoRetries || 0) >= ATTACHMENT_AUTO_RETRIES) continue;
    message.autoRetries = (message.autoRetries || 0) + 1;
    message.attachmentState = 'loading';
    if (group.id === activePrivateGroupId) replacePrivateGroupRow(group, message);
    queuePrivateGroupAttachmentLoad(group.id, message.id);
  }
}
window.addEventListener('online', () => retryTransientPrivateGroupAttachments(privateGroups.get(activePrivateGroupId)));
document.addEventListener('visibilitychange', () => { if (!document.hidden) retryTransientPrivateGroupAttachments(privateGroups.get(activePrivateGroupId)); });

// ---- message history on this device -----------------------------------------
// The server sends the newest 200 messages and keeps 1000. The messages it
// sends are also saved here, still encrypted, so a group opens with its
// conversation already in place, works offline, and keeps what the server has
// since dropped. They live in the same IndexedDB store as one-to-one history,
// under `group:<id>`, ordered by the time the server stamped them.
const PRIVATE_GROUP_HISTORY_PAGE = 100;
const PRIVATE_GROUP_HISTORY_MAX_CHARS = 256 * 1024;
const privateGroupRestores = new Map();

// The part of a server message worth keeping, or null for one that is malformed.
function privateGroupHistoryEnvelope(message) {
  if (!message || typeof message.id !== 'string' || !message.id || message.id.length > 96) return null;
  if (typeof message.senderId !== 'string' || !message.senderId) return null;
  if (typeof message.ciphertext !== 'string' || !message.ciphertext || message.ciphertext.length > PRIVATE_GROUP_HISTORY_MAX_CHARS) return null;
  const createdAt = Number(message.createdAt);
  if (!Number.isFinite(createdAt) || createdAt <= 0) return null;
  return { id:message.id, senderId:message.senderId, ciphertext:message.ciphertext, keyVersion:Number(message.keyVersion) || 1,
    createdAt, kind:message.kind === 'edit' ? 'edit' : undefined, editOf:message.kind === 'edit' ? message.editOf : undefined };
}

function privateGroupHistoryPut(groupId, messages) {
  const code = privateGroupCacheCode(groupId);
  const rows = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const msg = privateGroupHistoryEnvelope(message);
    if (msg && !cacheRecordErased(code, msg.id)) rows.push({ code, id:msg.id, seq:msg.createdAt, msg });
  }
  if (!rows.length) return Promise.resolve(false);
  return historyTransaction('readwrite', store => { for (const row of rows) if (!cacheRecordErased(code, row.id)) store.put(row); }).catch(() => null);
}

// Adds decoded messages to the group, newest last, with no repeats. The window
// is how many stay in memory; it only grows when the reader asks for earlier ones.
// Returns the fresh (not-already-known) messages themselves, not just a
// count — pollPrivateGroup needs the actual records to decide which ones
// should count toward group.unread (see there).
function mergePrivateGroupMessages(group, incoming) {
  const known = new Set((group.messages || []).map(item => item.id));
  const fresh = incoming.filter(item => !known.has(item.id));
  group.messages = [...(group.messages || []), ...fresh].sort((a, b) => a.createdAt - b.createdAt).slice(-(group.messageWindow || 200));
  if (typeof applyPrivateGroupEdits === 'function') applyPrivateGroupEdits(group);
  return fresh;
}

function privateGroupOldestCreatedAt(group) {
  let oldest = 0;
  for (const message of group.messages || []) {
    if (message.pending || !(message.createdAt > 0)) continue;
    if (!oldest || message.createdAt < oldest) oldest = message.createdAt;
  }
  return oldest;
}

function privateGroupCanLoadEarlier(group) {
  return !!(group.localHasMore || group.hasOlder);
}

// Paints what this device already has, before (and without) the network.
function schedulePrivateGroupPreviewBackfill(group) {
  if (!group?.id || !hasPrivateGroupKeys(group)) return;
  enqueueMediaPreviewBackfill(`group:${group.id}`, async () => {
    const state = loadAccountState();
    if (!state || !hasPrivateGroupKeys(group)) return;
    const page = await historyStoreLoadPage(privateGroupCacheCode(group.id), { limit:HISTORY_LOAD_LIMIT });
    const decoded = await decodePrivateGroupBatch(group, state, page.messages);
    const native = await secureNativeLoadMessages(privateGroupCacheCode(group.id), HISTORY_LOAD_LIMIT);
    const previews = new Set(native.map(value => { try { return (typeof value === 'string' ? JSON.parse(value) : value)?.id; } catch (_) { return null; } }));
    const newestMedia = [...decoded].reverse().find(message => message.attachmentId);
    for (const message of decoded.reverse()) {
      if (!message.attachmentId || previews.has(message.id)) continue;
      enqueueMediaPreviewBackfill(`group:${group.id}:${message.id}`, async () => {
        if (!hasPrivateGroupKeys(group) || (group.hiddenIds || []).includes(message.id)
            || !nativeMessageCacheEligible(group, message)) return;
        let ciphertext = await attachmentCacheGet(privateGroupCacheCode(group.id), message.attachmentId);
        if (!ciphertext && message.id === newestMedia?.id && Number(message.createdAt) > Date.now() - 2 * 86400000) {
          ciphertext = await downloadRecentMediaWhileIdle('/api/groups/attachment/content', {
            accountId:state.accountId,sessionToken:state.sessionToken,groupId:group.id,attachmentId:message.attachmentId});
          if (loadAccountState()?.accountId !== state.accountId || privateGroups.get(group.id) !== group || (group.hiddenIds || []).includes(message.id)) return;
          if (ciphertext) await attachmentCachePut(privateGroupCacheCode(group.id),message.attachmentId,message.id,ciphertext);
        }
        if (!ciphertext) return;
        const next = await decodePrivateGroupAttachment(group, state, message, message.attachmentId, { localCiphertext:ciphertext });
        if ((group.hiddenIds || []).includes(message.id)) return;
        await queuePrivateGroupNativePreview(group, next);
      });
    }
  });
}

function restorePrivateGroupHistory(group, state) {
  if (group.historyRestored) return Promise.resolve();
  const existing = privateGroupRestores.get(group.id);
  if (existing) return existing;
  const job = (async () => {
    const page = await historyStoreLoadPage(privateGroupCacheCode(group.id), { limit:HISTORY_LOAD_LIMIT });
    group.historyRestored = true;
    if (!page.messages.length) {
      if (typeof isNativeApp === 'function' && isNativeApp()) await restorePrivateGroupNativePreviews(group);
      return;
    }
    const decoded = await decodePrivateGroupBatch(group, state, page.messages);
    mergePrivateGroupMessages(group, decoded);
    if (typeof isNativeApp === 'function' && isNativeApp()) await restorePrivateGroupNativePreviews(group);
    group.messageCursor = Math.max(group.messageCursor || 0, ...page.messages.map(message => Number(message.createdAt) || 0));
    group.localHasMore = page.hasMore;
    group.updatedAt = group.messages[group.messages.length - 1]?.createdAt || group.updatedAt;
    group.historyHydrated = true;
    schedulePrivateGroupPreviewBackfill(group);
    if (group.id === activePrivateGroupId) renderPrivateGroupMessages(group);
  })().catch(() => { group.historyRestored = true; }).finally(() => privateGroupRestores.delete(group.id));
  privateGroupRestores.set(group.id, job);
  return job;
}

async function pollPrivateGroup(render = false, groupId = activePrivateGroupId) {
  const state = loadAccountState(); const group = privateGroups.get(groupId);
  if (!state || !group) return false;
  // With no keys at all nothing can be read. Do not fetch, and above all do
  // not advance the cursor past messages that will be readable once the keys
  // are restored.
  if (!hasPrivateGroupKeys(group)) {
    if (group.id === activePrivateGroupId) renderPrivateGroupMessages(group);
    return false;
  }
  await restorePrivateGroupHistory(group, state);
  if (group.pendingServerDeletes?.length && Date.now() >= (group.serverDeleteRetryAt || 0)) flushPrivateGroupServerDeletes(group).catch(() => {});
  const result = await api('/api/groups/messages', { accountId:state.accountId, sessionToken:state.sessionToken, groupId:group.id,
    after:group.messageCursor || 0, oldest:privateGroupOldestCreatedAt(group) || undefined });
  // Offline (or a server hiccup) with history already on screen is still a usable group.
  if (result.error) return !!group.historyHydrated;
  const incomingRaw = result.messages || [];
  await privateGroupHistoryPut(group.id, incomingRaw);
  const decoded = await decodePrivateGroupBatch(group, state, incomingRaw);
  const fresh = mergePrivateGroupMessages(group, decoded);
  const changed = fresh.length > 0;
  group.messageCursor = Math.max(group.messageCursor || 0, Number(result.cursor) || 0);
  group.updatedAt = group.messages[group.messages.length - 1]?.createdAt || group.updatedAt;
  if (typeof result.hasOlder === 'boolean') group.hasOlder = result.hasOlder;
  const wasHydrated = group.historyHydrated;
  group.historyHydrated = true;
  // Server-authoritative catch-up path for group.unread — mirrors doPoll's
  // room.unread++ (client/index.html), which is what lets a room's badge
  // rebuild correctly even after messages arrived while nothing was polling
  // live. Without this, group.unread only ever moved via the live /ws/inbox
  // socket handler, which silently misses anything that arrived while the
  // app wasn't connected (locked/backgrounded device, exactly what a push
  // notification announces) — the badge just never appeared.
  if (changed && group.id !== activePrivateGroupId) {
    const lastReadAt = Number(group.lastReadAt) || 0;
    const newUnread = fresh.filter(message => !message.control && message.senderId !== state.accountId && Number(message.createdAt) > lastReadAt).length;
    if (newUnread > 0) {
      group.unread = (group.unread || 0) + newUnread;
      savePrivateGroupSessions();
      renderVaultList();
    }
  }
  if ((render || changed || !wasHydrated) && group.id === activePrivateGroupId) renderPrivateGroupMessages(group);
  return true;
}

// "Load earlier messages": this device's own history first, then the server's.
async function loadEarlierPrivateGroupMessages(groupId = activePrivateGroupId) {
  const state = loadAccountState(); const group = privateGroups.get(groupId);
  if (!state || !group || group.loadingEarlier) return;
  const button = document.querySelector('#group-chat-body .load-earlier-btn');
  group.loadingEarlier = true;
  if (button) { button.disabled = true; button.textContent = 'Loading…'; }
  try {
    const oldest = privateGroupOldestCreatedAt(group);
    let raw = [];
    if (oldest) {
      const page = await historyStoreLoadPage(privateGroupCacheCode(group.id), { beforeSeq:oldest, limit:PRIVATE_GROUP_HISTORY_PAGE });
      raw = page.messages;
      group.localHasMore = page.hasMore;
    }
    if (!raw.length) {
      const result = await api('/api/groups/messages', { accountId:state.accountId, sessionToken:state.sessionToken, groupId:group.id,
        before:oldest || undefined, limit:PRIVATE_GROUP_HISTORY_PAGE });
      if (result.error) { toast('Could not load earlier messages. Try again.'); return; }
      raw = result.messages || [];
      group.hasOlder = !!result.hasOlder && raw.length > 0;
      await privateGroupHistoryPut(group.id, raw);
    }
    if (!raw.length) { group.localHasMore = false; group.hasOlder = false; }
    else {
      const decoded = await decodePrivateGroupBatch(group, state, raw);
      group.messageWindow = Math.max(group.messageWindow || 200, (group.messages || []).length + decoded.length);
      mergePrivateGroupMessages(group, decoded);
    }
    if (group.id === activePrivateGroupId) {
      const body = document.getElementById('group-chat-body');
      const fromBottom = body ? body.scrollHeight - body.scrollTop - body.clientHeight : 0;
      renderPrivateGroupMessages(group, { keepDistanceFromBottom:raw.length ? fromBottom : null });
    }
  } catch (_) { toast('Could not load earlier messages. Try again.'); }
  finally {
    group.loadingEarlier = false;
    const again = document.querySelector('#group-chat-body .load-earlier-btn');
    if (again) { again.disabled = false; again.textContent = 'Load earlier messages'; }
  }
}

async function sendPrivateGroupMessage() {
  const state = loadAccountState(); const group = privateGroups.get(activePrivateGroupId);
  const input = document.getElementById('group-message-input'); const text = String(input?.value || '').trim();
  if (!state || !group || !text) return;
  if (groupEditingMessage) return submitPrivateGroupMessageEdit(state, group, text);
  if (input.dataset.sending === '1') return;
  const key = group.keys?.[group.keyVersion]; if (!key) { toast('Group encryption key is not ready'); return; }
  // Disabling a focused textarea dismisses the software keyboard. Keep it
  // active and use an in-flight marker to prevent duplicate sends instead.
  input.dataset.sending = '1';
  try {
    const messageId = newMsgId();
    // A plain message stays plain text; only a reply needs the wrapper.
    const reply = groupReplyTo ? { ...groupReplyTo } : null;
    const ciphertext = await encryptPrivateGroupValue(key, reply ? { type:'group-text', text, reply } : text);
    const result = await api('/api/groups/send', { accountId:state.accountId, sessionToken:state.sessionToken, groupId:group.id, messageId, ciphertext });
    if (result.error) throw new Error(result.error);
    input.value = ''; updatePrivateGroupComposer(); cancelPrivateGroupReply();
    group.messages = [...(group.messages || []), { id:messageId, senderId:state.accountId, text, reply:reply || undefined, createdAt:result.createdAt, keyVersion:result.keyVersion }];
    group.updatedAt = result.createdAt; renderPrivateGroupMessages(group); renderVaultList();
    input.focus({ preventScroll:true });
  } catch (error) { toast(error.message || 'Message could not be sent'); }
  finally { delete input.dataset.sending; input.focus({ preventScroll:true }); }
}

async function sendPrivateGroupCaptureEvent(type) {
  if (!['screenshot','screen-recording'].includes(type) || document.hidden || !tabFocused) return false;
  const state = loadAccountState();
  const group = privateGroups.get(activePrivateGroupId);
  const key = group?.keys?.[group?.keyVersion];
  if (!state || !group || !key || !document.getElementById('group-chat')?.classList.contains('open')) return false;
  const messageId = newMsgId();
  const ciphertext = await encryptPrivateGroupValue(key, { type:'group-capture-event', event:type });
  const result = await api('/api/groups/send', {
    accountId:state.accountId, sessionToken:state.sessionToken, groupId:group.id,
    messageId, ciphertext, privacyEvent:type,
  });
  if (result.error) throw new Error(result.error);
  group.messages = [...(group.messages || []), {
    id:messageId, senderId:state.accountId, captureEvent:type,
    createdAt:result.createdAt, keyVersion:result.keyVersion,
  }];
  group.updatedAt = result.createdAt;
  renderPrivateGroupMessages(group);
  renderVaultList();
  return true;
}

// Search matches a name or any part of a Private Number (digits only, so
// "24-8059" and "248059" find the same person).
function groupSearchMatches(query, ...fields) {
  const q = String(query || '').trim().toLocaleLowerCase();
  if (!q) return true;
  const digits = q.replace(/\D/g, '');
  return fields.some(field => {
    const text = String(field || '').toLocaleLowerCase();
    return text.includes(q) || (digits.length > 0 && text.replace(/\D/g, '').includes(digits));
  });
}

const GROUP_ICONS = {
  add: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="22" y1="11" x2="16" y2="11"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
  leave: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  remove: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="17" y1="11" x2="23" y2="11"/>',
  report: '<circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/>',
  admin: '<path d="M5 9l3 3 4-7 4 7 3-3-1.5 9h-11z"/><path d="M7 21h10"/>',
};
function groupIconButton(kind, label, onclick, icon) {
  return `<button class="${kind}" type="button" onclick="${onclick}" aria-label="${label}" title="${label}"><svg viewBox="0 0 24 24" aria-hidden="true">${GROUP_ICONS[icon]}</svg></button>`;
}

function renderGroupMembersList(query = '') {
  const group = privateGroups.get(activePrivateGroupId); const state = loadAccountState(); if (!group || !state) return;
  const owner = group.ownerId === state.accountId;
  const shown = (group.members || []).filter(member => groupSearchMatches(query, member.displayName || 'Vaultlix member', member.privateNumber));
  document.getElementById('group-members-list').innerHTML = shown.length
    ? shown.map(member => `<div class="group-member"><span><strong>${escHtml(member.displayName || 'Vaultlix member')}${member.accountId === state.accountId ? ' · You' : ''}</strong><small>${escHtml(formatPrivateNumber(member.privateNumber))}${member.role === 'owner' ? ' · Owner' : member.role === 'admin' ? ' · Admin' : ''}</small></span>${member.accountId !== state.accountId ? `<span>${owner ? `<button type="button" class="icon-btn admin${member.role === 'admin' ? ' active' : ''}" onclick="setPrivateGroupMemberRole('${escHtml(member.accountId)}','${member.role === 'admin' ? 'member' : 'admin'}')" aria-label="${member.role === 'admin' ? 'Remove admin' : 'Make admin'}" title="${member.role === 'admin' ? 'Remove admin' : 'Make admin'}"><svg viewBox="0 0 24 24" aria-hidden="true">${GROUP_ICONS.admin}</svg></button><button type="button" class="icon-btn" onclick="removePrivateGroupMember('${escHtml(member.accountId)}')" aria-label="Remove from group" title="Remove from group"><svg viewBox="0 0 24 24" aria-hidden="true">${GROUP_ICONS.remove}</svg></button>` : ''}<button type="button" class="icon-btn report" onclick="reportPrivateGroupMember('${escHtml(member.accountId)}')" aria-label="Report or block" title="Report or block"><svg viewBox="0 0 24 24" aria-hidden="true">${GROUP_ICONS.report}</svg></button></span>` : ''}</div>`).join('')
    : '<div class="group-chat-empty" style="padding:22px 0">No one in this group matches.</div>';
}

function choosePrivateGroupProfileImage() {
  const state = loadAccountState();
  const group = privateGroups.get(activePrivateGroupId);
  if (!canEditPrivateGroupProfile(group, state)) {
    toast('Only a group owner or admin can change the group image');
    return;
  }
  const input = document.getElementById('group-profile-image-input');
  if (input) { input.value = ''; input.click(); }
}

function openPrivateGroupProfileImage() {
  const group = privateGroups.get(activePrivateGroupId);
  const image = safeProfileImageUri(group?.profileImage);
  if (!image) { toast('This group has no image yet'); return; }
  viewImage(image, { hideDownload:true, zIndex:10060 });
}

function handlePrivateGroupProfileAvatarTap() {
  const group = privateGroups.get(activePrivateGroupId);
  if (group?.profileImage) openPrivateGroupProfileImage();
  else choosePrivateGroupProfileImage();
}

async function compressPrivateGroupProfileImage(file) {
  // compressProfileImage already produces the encrypted profile asset at
  // 512×512 within the server's size budget. Reusing it directly avoids the
  // former second 256×256 / 96 KB pass that made full-screen previews blocky.
  return compressProfileImage(file);
}

async function updatePrivateGroupProfileImage(profileImage) {
  const state = loadAccountState();
  const group = privateGroups.get(activePrivateGroupId);
  if (!canEditPrivateGroupProfile(group, state)) return false;
  const cleanImage = safeProfileImageUri(profileImage);
  const encryptedProfileImage = cleanImage
    ? await encryptPrivateGroupValue(group.keys?.[group.keyVersion], cleanImage)
    : null;
  const result = await api('/api/groups/profile-image', {
    accountId:state.accountId,
    sessionToken:state.sessionToken,
    groupId:group.id,
    encryptedProfileImage,
  });
  if (result.error) throw new Error(result.error);
  group.profileImage = cleanImage;
  group.encryptedProfileImage = result.group.encryptedProfileImage || null;
  group.profileImageKeyVersion = Number(result.group.profileImageKeyVersion) || null;
  group.updatedAt = result.group.updatedAt;
  savePrivateGroupSessions();
  renderPrivateGroupProfile(group);
  renderVaultList();
  return true;
}

async function handlePrivateGroupProfileImage(event) {
  const file = event?.target?.files?.[0];
  if (!file) return;
  try {
    const image = await compressPrivateGroupProfileImage(file);
    await updatePrivateGroupProfileImage(image);
    toast('Group image updated');
  } catch (error) { toast(error.message || 'Could not update the group image'); }
  finally { if (event?.target) event.target.value = ''; }
}

async function removePrivateGroupProfileImage() {
  const group = privateGroups.get(activePrivateGroupId);
  if (!group?.profileImage || !confirm('Remove this group image?')) return;
  try { await updatePrivateGroupProfileImage(null); toast('Group image removed'); }
  catch (error) { toast(error.message || 'Could not remove the group image'); }
}

function openGroupMembers() {
  const group = privateGroups.get(activePrivateGroupId); const state = loadAccountState(); if (!group || !state) return;
  const owner = group.ownerId === state.accountId;
  const profileEditor = canEditPrivateGroupProfile(group, state);
  const search = document.getElementById('group-members-search');
  if (search) search.value = '';
  renderPrivateGroupProfile(group);
  const profileAvatar = document.getElementById('group-profile-avatar');
  if (profileAvatar) {
    profileAvatar.disabled = !group.profileImage && !profileEditor;
    profileAvatar.setAttribute('aria-label', group.profileImage
      ? 'View group image'
      : profileEditor ? 'Add group image' : 'Group image');
  }
  const profileButtons = document.getElementById('group-profile-buttons');
  if (profileButtons) profileButtons.innerHTML = profileEditor
    ? `<button type="button" onclick="choosePrivateGroupProfileImage()">${group.profileImage ? 'Change image' : 'Add image'}</button>${group.profileImage ? '<button class="remove" type="button" onclick="removePrivateGroupProfileImage()">Remove</button>' : ''}`
    : '';
  renderGroupMembersList('');
  document.getElementById('group-members-actions').innerHTML = `${owner
    ? groupIconButton('add', 'Add people', 'openAddGroupMembers()', 'add') + groupIconButton('danger', 'Delete group', 'deletePrivateGroup()', 'trash')
    : groupIconButton('danger', 'Leave group', 'leavePrivateGroup()', 'leave')}${groupIconButton('close', 'Close', 'closeGroupMembers()', 'close')}`;
  document.getElementById('group-members').classList.add('open');
}

async function setPrivateGroupMemberRole(memberAccountId, role) {
  const state = loadAccountState();
  const group = privateGroups.get(activePrivateGroupId);
  if (!state || !group || group.ownerId !== state.accountId || memberAccountId === state.accountId) return;
  const action = role === 'admin' ? 'make this person an admin' : 'remove this person as admin';
  if (!confirm(`Are you sure you want to ${action}?`)) return;
  try {
    const result = await api('/api/groups/member-role', {
      accountId:state.accountId, sessionToken:state.sessionToken,
      groupId:group.id, memberAccountId, role,
    });
    if (result.error) throw new Error(result.error);
    group.members = result.group.members;
    group.updatedAt = result.group.updatedAt;
    savePrivateGroupSessions();
    renderGroupMembersList(document.getElementById('group-members-search')?.value || '');
    toast(role === 'admin' ? 'Group admin added' : 'Group admin removed');
  } catch (error) { toast(error.message || 'Could not update the group admin'); }
}

function closeGroupMembers() { document.getElementById('group-members')?.classList.remove('open'); }

// Contacts the owner could add: securely connected, on this account, and not
// already in the group (matched by the conversation used to wrap their key, or
// by Private Number in case the conversation was re-created).
function groupAddCandidates(group, roomList, accountId) {
  const inGroupRooms = new Set((group.members || []).map(member => member.wrapRoomCode).filter(Boolean));
  const inGroupNumbers = new Set((group.members || []).map(member => String(member.privateNumber || '')).filter(Boolean));
  return roomList.filter(room => room.sharedKey && room.peerPrivateNumber && room.ownerAccountId === accountId
    && !room.reconnectRequired && !inGroupRooms.has(room.code) && !inGroupNumbers.has(String(room.peerPrivateNumber)));
}

function openAddGroupMembers() {
  const group = privateGroups.get(activePrivateGroupId); const state = loadAccountState();
  if (!group || !state || group.ownerId !== state.accountId) return;
  const eligible = groupAddCandidates(group, [...rooms.values()].filter(room => !roomConcealed(room)), state.accountId);
  const room = 49 - Math.max(0, (group.members?.length || 1) - 1);
  document.getElementById('group-add-list').innerHTML = eligible.length
    ? eligible.map(entry => `<label class="group-contact" data-search-name="${escHtml(roomDisplayLabel(entry))}" data-search-number="${escHtml(String(entry.peerPrivateNumber))}"><input type="checkbox" value="${escHtml(entry.code)}"><span>${escHtml(roomDisplayLabel(entry))}<small>${escHtml(formatPrivateNumber(entry.peerPrivateNumber))}</small></span></label>`).join('')
    : '<div class="group-chat-empty" style="padding:24px">Everyone you are connected with is already in this group.</div>';
  document.getElementById('group-add-note').textContent = room <= 0
    ? 'This group is full.'
    : 'New people can read messages sent after they join, not earlier ones.';
  document.getElementById('group-add-submit').disabled = !eligible.length || room <= 0;
  const search = document.getElementById('group-add-search');
  if (search) { search.value = ''; search.hidden = !eligible.length; }
  filterGroupAddList('');
  document.getElementById('group-add-overlay').classList.add('open');
}

// Hides rows instead of rebuilding them, so people already ticked stay ticked
// while the list is narrowed.
function filterGroupAddList(query) {
  let visible = 0;
  const rows = document.querySelectorAll('#group-add-list .group-contact');
  rows.forEach(row => {
    const match = groupSearchMatches(query, row.dataset.searchName, row.dataset.searchNumber);
    row.hidden = !match;
    if (match) visible++;
  });
  const empty = document.getElementById('group-add-empty');
  if (empty) empty.hidden = !rows.length || visible !== 0;
}

function closeAddGroupMembers() { document.getElementById('group-add-overlay')?.classList.remove('open'); }

async function addPrivateGroupMembers() {
  const group = privateGroups.get(activePrivateGroupId); const state = loadAccountState();
  if (!group || !state || group.ownerId !== state.accountId) return;
  const codes = [...document.querySelectorAll('#group-add-list input:checked')].map(input => input.value);
  if (!codes.length) { toast('Select at least one contact'); return; }
  const button = document.getElementById('group-add-submit');
  button.disabled = true; button.textContent = 'Adding…';
  try {
    await rotatePrivateGroupKey(group, null, codes);
    closeAddGroupMembers(); closeGroupMembers(); openGroupMembers();
    document.getElementById('group-chat-sub').textContent = `${group.members?.length || 1} members · end-to-end encrypted`;
    toast(codes.length === 1 ? 'Person added to the group' : `${codes.length} people added to the group`);
  } catch (error) { toast(error.message || 'People could not be added'); }
  finally { button.disabled = false; button.textContent = 'Add to group'; }
}

async function rotatePrivateGroupKey(group, removedAccountId = null, addRoomCodes = []) {
  const state = loadAccountState(); if (!state || group.ownerId !== state.accountId) return false;
  const nextVersion = Number(group.keyVersion) + 1;
  const encodedKey = bytesToBase64UrlCompact(crypto.getRandomValues(new Uint8Array(32)));
  const encryptedName = await encryptPrivateGroupValue(encodedKey, group.name);
  const encryptedProfileImage = group.profileImage
    ? await encryptPrivateGroupValue(encodedKey, group.profileImage)
    : null;
  const remaining = (group.members || []).filter(member => member.accountId !== state.accountId && member.accountId !== removedAccountId);
  const envelopes = [];
  for (const member of remaining) {
    const room = rooms.get(member.wrapRoomCode);
    if (!room?.sharedKey) throw new Error(`Open the secure conversation with ${member.displayName || 'a member'} before changing membership.`);
    const wrappedKey = await encryptMsg(room, JSON.stringify({ type:'private-group-key', groupKeyId:group.keyBinding, version:nextVersion, key:encodedKey }));
    envelopes.push({ accountId:member.accountId, wrapRoomCode:member.wrapRoomCode, wrappedKey });
  }
  // New people get the new key wrapped for them on their own conversation
  // with the owner, exactly like the founding members did at creation.
  const additions = [];
  for (const code of addRoomCodes) {
    const room = rooms.get(code);
    if (!room?.sharedKey) throw new Error('One contact is not securely connected yet');
    const wrappedKey = await encryptMsg(room, JSON.stringify({ type:'private-group-key', groupKeyId:group.keyBinding, version:nextVersion, key:encodedKey }));
    additions.push({ roomCode:code, wrappedKey });
  }
  const result = additions.length
    ? await api('/api/groups/add-members', { accountId:state.accountId, sessionToken:state.sessionToken,
        groupId:group.id, encryptedName, encryptedProfileImage, envelopes, additions })
    : await api('/api/groups/rekey', { accountId:state.accountId, sessionToken:state.sessionToken,
        groupId:group.id, removedAccountId, encryptedName, encryptedProfileImage, envelopes });
  if (result.error) throw new Error(result.error);
  group.keys = { ...(group.keys || {}), [nextVersion]:encodedKey };
  group.keyVersion = nextVersion; group.requiresRekey = false; group.members = result.group.members; group.updatedAt = result.group.updatedAt;
  group.encryptedProfileImage = result.group.encryptedProfileImage || null;
  group.profileImageKeyVersion = Number(result.group.profileImageKeyVersion) || null;
  savePrivateGroupSessions(); scheduleAccountSync(); renderVaultList(); return true;
}

async function removePrivateGroupMember(accountId) {
  const group = privateGroups.get(activePrivateGroupId); if (!group || !confirm('Remove this member from the private group?')) return;
  try { await rotatePrivateGroupKey(group, accountId); closeGroupMembers(); openGroupMembers(); toast('Member removed and group key changed'); }
  catch (error) { toast(error.message || 'Member could not be removed'); }
}

async function reportPrivateGroupMember(accountId) {
  const state = loadAccountState(); const group = privateGroups.get(activePrivateGroupId);
  if (!state || !group) return;
  const reason = String(prompt('Reason: spam, harassment, threats, sexual, illegal, or other', 'harassment') || '').trim().toLowerCase();
  if (!['spam','harassment','threats','sexual','illegal','other'].includes(reason)) { toast('Choose one of the listed report reasons'); return; }
  const includeMessages = confirm('Include up to five recent readable messages from this member with the report? This shares those message contents with Vaultlix safety staff.');
  const messages = includeMessages ? (group.messages || []).filter(message => message.senderId === accountId).slice(-5).map(message => ({ content:message.text, ts:message.createdAt })) : [];
  const result = await api('/api/groups/report', { accountId:state.accountId, sessionToken:state.sessionToken,
    groupId:group.id, reportedAccountId:accountId, reason, messages });
  if (result.error) { toast(result.error); return; }
  try {
    if (group.ownerId === state.accountId) {
      await rotatePrivateGroupKey(group, accountId);
      closeGroupMembers(); openGroupMembers();
    } else {
      await api('/api/groups/leave', { accountId:state.accountId, sessionToken:state.sessionToken, groupId:group.id });
      forgetPrivateGroupData(group.id); privateGroups.delete(group.id); savePrivateGroupSessions(); scheduleAccountSync(); closeGroupMembers(); closePrivateGroup();
    }
  } catch (error) { console.error('Group safety exit failed', error); }
  toast('Report sent and member blocked');
}

async function leavePrivateGroup() {
  const state = loadAccountState(); const group = privateGroups.get(activePrivateGroupId);
  if (!state || !group || !confirm('Leave this private group?')) return;
  const result = await api('/api/groups/leave', { accountId:state.accountId, sessionToken:state.sessionToken, groupId:group.id });
  if (result.error) { toast(result.error); return; }
  forgetPrivateGroupData(group.id); privateGroups.delete(group.id); savePrivateGroupSessions(); scheduleAccountSync(); closeGroupMembers(); closePrivateGroup(); toast('You left the group');
}

async function deletePrivateGroup() {
  const state = loadAccountState(); const group = privateGroups.get(activePrivateGroupId);
  if (!state || !group || !confirm('Delete this private group for every member?')) return;
  const result = await api('/api/groups/delete', { accountId:state.accountId, sessionToken:state.sessionToken, groupId:group.id });
  if (result.error) { toast(result.error); return; }
  forgetPrivateGroupData(group.id); privateGroups.delete(group.id); savePrivateGroupSessions(); scheduleAccountSync(); closeGroupMembers(); closePrivateGroup(); toast('Private group deleted');
}
