const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
const start=source.indexOf('function decodeExternalShareFile(');
const end=source.indexOf('\nfunction closeExternalShareChooser',start);
function decoder(limit=50*1024*1024) {
 const context=vm.createContext({String,Math,Date,Uint8Array,File,atob,MAX_FILE_SIZE:limit,
  isValidMediaBase64:s=>typeof s==='string'&&s.length>0&&/^[A-Za-z0-9+/]+={0,2}$/.test(s)});
 vm.runInContext(source.slice(start,end),context);return context.decodeExternalShareFile;
}
test('Android document handoff retains PDF bytes, MIME and original filename',async()=>{
 const bytes=Buffer.from('%PDF-1.7\noriginal document bytes');
 const file=decoder()({name:'Invoice 001.pdf',mime:'application/pdf',base64:bytes.toString('base64')});
 assert.equal(file.name,'Invoice 001.pdf');assert.equal(file.type,'application/pdf');
 assert.deepEqual(Buffer.from(await file.arrayBuffer()),bytes);
});
test('shared vCards retain complete selected contact details without importing an address book',async()=>{
 const card='BEGIN:VCARD\r\nVERSION:3.0\r\nFN:தினேஷ்\r\nTEL:+441234567890\r\nEMAIL:test@example.test\r\nEND:VCARD\r\n';
 const file=decoder()({name:'Dinesh Accounts.vcf',mime:'text/x-vcard',base64:Buffer.from(card).toString('base64')});
 assert.equal(file.name,'Dinesh Accounts.vcf');assert.equal(file.type,'text/x-vcard');assert.equal(await file.text(),card);
});
test('generic files work while size, MIME and filename guards remain enforced',()=>{
 const decode=decoder(5);
 assert.equal(decode({name:'data.bin',base64:Buffer.alloc(5,1).toString('base64')}).size,5);
 assert.equal(decode({name:'large.pdf',mime:'application/pdf',base64:Buffer.alloc(6,1).toString('base64')}),null);
 assert.equal(decode({name:'bad.pdf',mime:'application/pdf\ninvalid',base64:'eA=='}),null);
 assert.equal(decode({name:'../name.vcf',mime:'text/vcard',base64:'eA=='}).name,'.._name.vcf');
});
test('native share receiver still requires explicit recipient selection and retains staging under App Lock',()=>{
 assert.match(source,/if \(quickLockActive\) return false/);
 const receive=source.slice(source.indexOf('window.vaultlixReceiveExternalShare = function'),source.indexOf('// One shared send path',source.indexOf('window.vaultlixReceiveExternalShare = function')));
 assert.match(receive,/return showExternalShareChooser\(\)/);
 assert.doesNotMatch(receive,/sendFileMessage|sendSelectedFilesToRoom/);
});
