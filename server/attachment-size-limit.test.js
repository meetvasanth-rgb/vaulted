const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const client = fs.readFileSync(path.join(root, 'client', 'index.html'), 'utf8');
const groups = fs.readFileSync(path.join(root, 'client', 'groups.js'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');

test('direct and private-group file attachments allow 100 MB sources', () => {
  assert.match(client, /const MAX_FILE_SIZE = 100 \* 1024 \* 1024/);
  assert.match(client, /maximum 100MB/);
  assert.match(groups, /const MAX_PRIVATE_GROUP_FILE_BYTES = 100 \* 1024 \* 1024/);
  assert.match(groups, /maximum 100MB/);
});

test('encrypted attachment ceilings accommodate double-base64 expansion', () => {
  assert.match(client, /const MAX_ENCRYPTED_ATTACHMENT_BYTES = 192 \* 1024 \* 1024/);
  assert.match(groups, /const MAX_PRIVATE_GROUP_ATTACHMENT_BYTES = 192 \* 1024 \* 1024/);
  assert.match(server, /const MAX_MESSAGE_CONTENT_BYTES = 192 \* 1024 \* 1024/);
  assert.match(server, /const BODY_LIMIT_SEND = 20 \* 1024 \* 1024/);
});

test('group profile images stay encrypted and receive a narrowly scoped request allowance', () => {
  assert.match(groups, /encryptPrivateGroupValue\(group\.keys\?\.\[group\.keyVersion\], cleanImage\)/);
  assert.match(groups, /compressPrivateGroupProfileImage/);
  assert.match(server, /const BODY_LIMIT_GROUP_PROFILE = 700 \* 1024/);
  assert.match(server, /pathname === '\/api\/groups\/profile-image'/);
  assert.match(server, /encryptedProfileImage:group\.encryptedProfileImage \|\| null/);
});

test('a full 100 MiB attachment fits the encrypted envelope and native base64 guards', () => {
  const raw = 100 * 1024 * 1024;
  const innerBase64 = 4 * Math.ceil(raw / 3);
  const envelope = 4 * Math.ceil((innerBase64 + 1024 * 1024 + 16) / 3) + 64;
  assert.ok(envelope < 192 * 1024 * 1024, 'room for encrypted bytes plus bounded metadata');
  assert.ok(innerBase64 + 128 < 144_000_000, 'native data URL guards must allow the full raw limit');
  const ios = fs.readFileSync(path.join(root, 'mobile/ios/App/App/SceneDelegate.swift'),'utf8');
  const share = fs.readFileSync(path.join(root,'mobile/ios/App/VaultlixShare/ShareViewController.swift'),'utf8');
  const android = fs.readFileSync(path.join(root,'mobile/android/app/src/main/java/com/vaultlix/app/MainActivity.java'),'utf8');
  for (const code of [ios, android]) {
    assert.match(code,/144_000_000/);
    assert.doesNotMatch(code,/72_000_000|(?:^|[^0-9])50 \* 1024 \* 1024/);
  }
  assert.match(share,/maximumSourceBytes = 100 \* 1024 \* 1024/);
  assert.match(share,/maximumEncryptedBytes = 192 \* 1024 \* 1024/);
  assert.match(client,/ATTACHMENT_CACHE_MAX_ITEM_BYTES = 192 \* 1024 \* 1024/);
  assert.match(client,/ATTACHMENT_CACHE_MAX_BYTES = 600 \* 1024 \* 1024/);
  assert.match(server,/const FIXED_BASELINE = 150 \* 1024 \* 1024/);
  assert.match(client,/MAX_VIDEO_SOURCE_BYTES = 150 \* 1024 \* 1024/);
});


test('a compressed result exactly at the limit is accepted despite base64 padding', async () => {
  const vm = require('node:vm');
  const start = client.indexOf('async function compressVideoFile(');
  const end = client.indexOf('function createVideoAttachmentThumbnail(', start);
  const context = { MAX_VIDEO_SOURCE_BYTES:10, MAX_COMPRESSED_VIDEO_BYTES:1,
    nativeChunkedVideoCompressionAvailable:()=>true,
    requestNativeVideoCompression:async()=>({ok:true,base64:'YQ==',mime:'video/mp4'}),
    isValidMediaBase64:()=>true };
  vm.createContext(context);vm.runInContext(client.slice(start,end),context);
  const accepted = await context.compressVideoFile({size:2,name:'clip.mov',type:'video/quicktime'});
  assert.equal(accepted.base64,'YQ==');
  context.requestNativeVideoCompression=async()=>({ok:true,base64:'YWI=',mime:'video/mp4'});
  assert.equal(await context.compressVideoFile({size:3,name:'clip.mov'}),null);
});
