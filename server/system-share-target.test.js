const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('Android registers Vaultlix for one or many shared files', () => {
  const manifest = read('mobile/android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android\.intent\.action\.SEND[\s\S]*?android:mimeType="\*\/\*"/);
  assert.match(manifest, /android\.intent\.action\.SEND_MULTIPLE[\s\S]*?android:mimeType="\*\/\*"/);
  const activity = read('mobile/android/app/src/main/java/com/vaultlix/app/MainActivity.java');
  assert.match(activity, /captureExternalShare\(getIntent\(\)\)/);
  assert.match(activity, /window\.vaultlixReceiveExternalShare/);
  assert.match(activity, /50 \* 1024 \* 1024/);
});

test('iOS embeds a photo, video and file Share Extension with the same private app group', () => {
  const project = read('mobile/ios/App/App.xcodeproj/project.pbxproj');
  assert.match(project, /VaultlixShare\.appex in Embed Foundation Extensions/);
  assert.match(project, /productType = "com\.apple\.product-type\.app-extension"/);
  assert.match(project, /PRODUCT_BUNDLE_IDENTIFIER = com\.vaultlix\.app\.Share/);
  const plist = read('mobile/ios/App/VaultlixShare/Info.plist');
  assert.match(plist, /com\.apple\.share-services/);
  assert.match(plist, /UTI-CONFORMS-TO \"public.data\"/);
  assert.match(plist, /UTI-CONFORMS-TO \"public.vcard\"/);
  assert.match(plist, /UTI-CONFORMS-TO \"public.file-url\"/);
  assert.doesNotMatch(plist, /TRUEPREDICATE/);
  const entitlements = read('mobile/ios/App/VaultlixShare/VaultlixShare.entitlements');
  assert.match(entitlements, /group\.com\.vaultlix\.app/);
  assert.match(entitlements, /keychain-access-groups/);
  const controller = read('mobile/ios/App/VaultlixShare/ShareViewController.swift');
  assert.match(controller, /vaultlix\.share\.app-lock\.v1/);
  assert.match(controller, /CCKeyDerivationPBKDF/);
  assert.match(controller, /NativeCallRoomStore\.shared\.shareEligibleRooms\(\)/);
  assert.match(controller, /titleLabel\.text = "Send to"/);
  assert.match(controller, /recipientsScroll\.heightAnchor\.constraint\(equalToConstant: 58\)/);
  assert.match(controller, /preferredContentSize = UIScreen\.main\.bounds\.size/);
  assert.match(controller, /sheet\.detents = \[\.large\(\)\]/);
  assert.match(controller, /configuration\.image = UIImage\(systemName: selected \? "checkmark\.circle\.fill" : "circle"\)/);
  assert.match(controller, /sendButton\.addTarget\(self, action: #selector\(sendToSelectedRecipient\)/);
  assert.match(controller, /recipientsHeightConstraint\?\.constant = min\(availableHeight, rowHeights \+ separatorHeights\)/);
  assert.match(controller, /"imagePreview": attachment\.imagePreview/);
  assert.match(controller, /preparedFile\(data, type: input\.type/);
  assert.match(controller, /videoThumbnail\(data: data, filename: name\)/);
  assert.match(controller, /return preparedAttachments\.map\(filePayload\)/);
  assert.match(controller, /"vaultlix\.share-sent\.v1\." \+ msgId/);
  assert.match(controller, /AES\.GCM\.seal/);
  assert.match(controller, /import ImageIO/);
  assert.match(controller, /CGImageSourceCreateThumbnailAtIndex/);
  assert.match(controller, /kCGImageSourceThumbnailMaxPixelSize: 2048/);
  assert.match(controller, /func loadProvider\(at index: Int\)/);
  assert.doesNotMatch(controller, /UIImage\(data:/);
  assert.match(controller, /\/api\/attachment\/prepare/);
  assert.match(controller, /\/api\/send/);
  assert.match(controller, /obj:v1:/);
  assert.doesNotMatch(controller, /extensionContext\?\.open\(/);
  assert.match(project, /434ACA8947C20A71CB935E9A \/\* NativeCallRoomStore\.swift in Sources \*\//);
  const scene = read('mobile/ios/App/App/SceneDelegate.swift');
  assert.match(scene, /flushPendingExternalShares\(\)/);
  assert.match(scene, /window\.vaultlixReceiveExternalShare/);
  assert.match(scene, /syncShareExtension/);
});

test('the recipient chooser feeds shared images into the existing encrypted attachment path', () => {
  const client = read('client/index.html');
  assert.match(client, /window\.vaultlixReceiveExternalShare = function/);
  assert.match(client, /if \(quickLockActive\) return false/);
  assert.match(client, /postMessage\(\{ action:'flushExternalShares' \}\)/);
  assert.match(client, /showExternalShareChooser\(\)/);
  assert.match(client, /await sendSelectedFilesToRoom\(room, files\)/);
  assert.match(client, /encryptedPayload = await encryptMsg\(room, payload\)/);
  assert.match(client, /syncNativeShareExtensionState/);
  assert.match(client, /!isChatHidden\(room\.code\)/);
  const scene = read('mobile/ios/App/App/SceneDelegate.swift');
  assert.match(scene, /if action == "flushExternalShares" \{\s*flushPendingExternalShares\(\)/);
});
