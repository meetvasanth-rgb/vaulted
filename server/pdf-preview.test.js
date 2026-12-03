'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const client = fs.readFileSync(path.join(root, 'client/index.html'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
const android = fs.readFileSync(path.join(root, 'mobile/android/app/src/main/java/com/vaultlix/app/MainActivity.java'), 'utf8');
const ios = fs.readFileSync(path.join(root, 'mobile/ios/App/App/SceneDelegate.swift'), 'utf8');

test('PDF previews render only on-device and travel inside the encrypted file payload', () => {
  assert.match(client, /import\('\/vendor\/pdf\.min\.mjs\?v=legacy-6\.3\.289-1'\)/);
  assert.match(client, /getDocument\(pdfDocumentOptions\(bytes\)\)/);
  assert.match(client, /pdfPreview,[\s\S]{0,100}pageCount:Number\(pageCount\)/);
  assert.match(client, /safeImageDataUri\('image\/jpeg', parsed\.pdfPreview\)/);
  assert.doesNotMatch(client, /cdnjs|unpkg|jsdelivr/);
});

test('the pinned PDF renderer and worker are served from Vaultlix itself', () => {
  assert.match(server, /url === '\/vendor\/pdf\.min\.mjs'/);
  assert.match(server, /pdfjs-dist\/legacy\/build\/pdf\.worker\.min\.mjs/);
  assert.match(server, /'\.mjs':'text\/javascript'/);
});

test('tapping a PDF opens the in-app viewer before sharing', () => {
  assert.match(client, /id="pdf-preview-overlay"/);
  assert.match(client, /if \(isPdfAttachment\(rec\.mime, rec\.fileName\)\) \{ openPdfPreview\(rec\); return; \}/);
  assert.match(client, /function changePdfPreviewPage\(direction\)/);
  assert.match(client, /function shareOpenPdf\(\)/);
});

test('PDF preview offers compact share and real platform download actions', () => {
  assert.match(client, /onclick="downloadOpenPdf\(\)" aria-label="Download PDF"/);
  assert.match(client, /onclick="shareOpenPdf\(\)" aria-label="Share PDF"/);
  assert.doesNotMatch(client, />Share PDF<\/button>/);
  assert.match(android, /public boolean saveMedia\(String dataUrl, String requestedName\)/);
  assert.match(android, /Intent\.ACTION_CREATE_DOCUMENT/);
  assert.match(ios, /if action == "saveMedia"/);
  assert.match(ios, /UIDocumentPickerViewController\(forExporting:/);
  assert.match(client, /onclick="openPdfInAnotherApp\(\)" aria-label="Open PDF with another app"/);
  assert.doesNotMatch(client, /Update Vaultlix to (?:download this PDF|choose a PDF app)/);
  assert.match(android, /Intent\.ACTION_VIEW/);
  assert.match(ios, /UIDocumentInteractionController\(url: fileURL\)/);
});

test('document rotation is enabled only while the PDF preview is open', () => {
  assert.match(client, /setDocumentPreviewRotation\(true\)/);
  assert.match(client, /setDocumentPreviewRotation\(false\)/);
  assert.match(android, /SCREEN_ORIENTATION_SENSOR/);
  assert.match(android, /SCREEN_ORIENTATION_PORTRAIT/);
  assert.match(ios, /setDocumentPreviewOpen\(_ open: Bool\)/);
});

test('PDF preview supports document-only pinch zoom and panning', () => {
  assert.match(client, /function applyPdfPreviewZoom\(zoom\)/);
  assert.match(client, /pdfTouchDistance\(event\.touches\)/);
  assert.match(client, /Math\.max\(1, Math\.min\(4,/);
  assert.match(client, /pdfPreviewStage\.scrollLeft =/);
  assert.match(client, /pdfPreviewStage\.scrollTop =/);
  assert.match(client, /touchmove'[\s\S]*passive:false/);
});

const vm = require('node:vm');
function previewHarness(createPreview) {
  const start=client.indexOf('const pdfPreviewQueue = new Map();');
  const end=client.indexOf('async function createPdfFirstPagePreview(',start);
  const cached=[];
  const context=vm.createContext({
    Map,Date,setTimeout,window:{},
    isPdfAttachment:(mime,name)=>mime==='application/pdf'||/\.pdf$/i.test(name),
    createPdfFirstPagePreview:createPreview,
    scheduleSecureNativeHistoryCache:(room,records)=>cached.push(...records),
    safeImageDataUri:(mime,value)=>'data:'+mime+';base64,'+value,
    formatFileSize:()=> '1 MB', document:{createElement:()=>({})},
  });
  vm.runInContext(client.slice(start,end),context);
  const rec={id:'pdf',kind:'file',fileName:'Original report.pdf',mime:'application/pdf',base64:'JVBERi0=',pdfPreview:null};
  const room={code:'local-chat',messages:[rec]};
  const box={replaceChildren(image){this.image=image;}};
  const row={isConnected:true,querySelector:selector=>selector==='.msg-pdf-preview'?box:{}};
  const wait=async()=>{while(vm.runInContext('pdfPreviewQueueBusy',context))await new Promise(resolve=>setTimeout(resolve,5));};
  return {context,rec,room,row,box,cached,wait};
}
test('legacy received PDFs are repaired locally without changing their filename or redrawing the chat',async()=>{
  let calls=0;
  const h=previewHarness(async()=>{calls++;return {base64:'preview',pageCount:3};});
  h.context.queuePdfAttachmentPreview(h.room,h.rec,h.row);
  h.context.queuePdfAttachmentPreview(h.room,h.rec,h.row);
  await h.wait();
  assert.equal(calls,1);
  assert.equal(h.rec.fileName,'Original report.pdf');
  assert.equal(h.rec.pdfPreview,'preview');
  assert.equal(h.rec.pageCount,3);
  assert.equal(h.cached[0],h.rec);
  assert.equal(h.box.image.alt,'First page of Original report.pdf');
});
test('deleted PDFs and failed renders cannot be repeatedly regenerated or reinserted',async()=>{
  const h=previewHarness(async()=>{h.rec.deleted=true;return {base64:'preview',pageCount:1};});
  h.context.queuePdfAttachmentPreview(h.room,h.rec,h.row);
  await h.wait();
  assert.equal(h.rec.pdfPreview,null);
  assert.equal(h.cached.length,0);
  let failures=0;
  const f=previewHarness(async()=>{failures++;return null;});
  f.context.queuePdfAttachmentPreview(f.room,f.rec,f.row);await f.wait();
  f.context.queuePdfAttachmentPreview(f.room,f.rec,f.row);await f.wait();
  assert.equal(failures,1);
});
test('iOS shares retain file-provider names and encrypt first-page PDF previews',()=>{
  const share=fs.readFileSync(path.join(root,'mobile/ios/App/VaultlixShare/ShareViewController.swift'),'utf8');
  assert.match(share,/loadFileRepresentation/);
  assert.match(share,/url\.lastPathComponent/);
  assert.match(share,/PDFDocument\(data: data\)/);
  assert.match(share,/page\.thumbnail\(of: size, for: \.cropBox\)/);
  assert.match(share,/"pdfPreview": attachment\.pdfPreview/);
  assert.match(share,/"pageCount": attachment\.pageCount/);
  assert.match(client,/wasmUrl:'\/vendor\/pdf\/wasm\/'/);
  assert.match(client,/standardFontDataUrl:'\/vendor\/pdf\/standard_fonts\/'/);
});
