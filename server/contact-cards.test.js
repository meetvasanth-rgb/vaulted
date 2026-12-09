const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const cards = require('../client/contact-cards.js');
const encode = s => Buffer.from(s).toString('base64');
test('contact preview retains UTF-8 names, folded lines, multiple phones and emails', () => {
 const data = encode('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:வசந்த் Kumar\r\nTEL;TYPE=CELL:+919123456789\r\nTEL:0441234567\r\nEMAIL:hello@example.com\r\nORG:Vault\r\n lix\r\nEND:VCARD');
 assert.deepEqual(cards.parse(data), [{name:'வசந்த் Kumar',phones:['+919123456789','0441234567'],emails:['hello@example.com'],company:'Vaultlix'}]);
});
test('vCard names support structured and quoted printable forms', () => {
 assert.equal(cards.parse(encode('BEGIN:VCARD\nN:Kumar;Vasanth;;;\nEND:VCARD'))[0].name, 'Vasanth Kumar');
 assert.equal(cards.parse(encode('BEGIN:VCARD\nFN;ENCODING=QUOTED-PRINTABLE:Jos=C3=A9\nEND:VCARD'))[0].name, 'José');
});
test('multiple contacts are selectable and all contact HTML is escaped', () => {
 const data = encode('BEGIN:VCARD\nFN:<img src=x onerror=alert(1)>\nTEL:+123\nEND:VCARD\nBEGIN:VCARD\nFN:Second\nEND:VCARD');
 const html = cards.render(data, 'a" onmouseover="bad', 'group');
 assert.equal(cards.parse(data).length, 2);
 assert.ok(html.includes('2 contacts'));
 assert.ok(html.includes('data-contact-add="1"'));
 assert.ok(html.includes('&lt;img'));
 assert.ok(!html.includes('<img'));
 assert.ok(!html.includes('data-contact-id="a" onmouseover='));
});
test('vCard aliases recognized; malformed and oversized contacts do not import', () => {
 for (const mime of ['text/vcard','text/x-vcard','text/directory','application/vcard']) assert.ok(cards.isVCard(mime,'contact'));
 assert.ok(cards.isVCard('application/octet-stream','Contact.VCF'));
 assert.ok(!cards.isVCard('application/pdf','Document.pdf'));
 assert.deepEqual(cards.parse('not base64!'), []);
 assert.deepEqual(cards.parse(encode('FN:Missing envelope')), []);
 assert.deepEqual(cards.parse('A'.repeat(12*1024*1024+1)), []);
 assert.ok(cards.render('invalid', 'a', 'direct').includes('disabled'));
});
test('cards and explicit native editors are wired for direct and group chats', () => {
 const client=fs.readFileSync('client/index.html','utf8'), groups=fs.readFileSync('client/groups.js','utf8');
 assert.ok(client.includes("VaultlixContacts.render(rec.base64, rec.id, 'direct')"));
 assert.ok(groups.includes("VaultlixContacts.render(message.attachment.data, message.id, 'group')"));
 assert.ok(client.includes('findMessageRec(card.dataset.contactId)?.base64'));
 assert.ok(client.includes("action:'addContact'"));
 const ios=fs.readFileSync('mobile/ios/App/App/SceneDelegate.swift','utf8');
 assert.ok(ios.includes('CNContactViewController(forNewContact: contact)'));
 assert.ok(!ios.includes('CNSaveRequest()'));
 const android=fs.readFileSync('mobile/android/app/src/main/java/com/vaultlix/app/MainActivity.java','utf8');
 assert.ok(android.includes('new Intent(Intent.ACTION_INSERT)'));
 assert.ok(android.includes('putParcelableArrayListExtra(ContactsContract.Intents.Insert.DATA, rows)'));
});
