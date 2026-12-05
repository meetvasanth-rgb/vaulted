const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
function gestures(zoom=1) {
  const handlers={};let closed=0;
  const stage={addEventListener:(name,fn)=>handlers[name]=fn,getBoundingClientRect:()=>({left:0,top:0}),scrollLeft:0,scrollTop:0};
  const context=vm.createContext({Math,Date,document:{querySelector:()=>stage},window:{addEventListener:()=>{}},closePdfPreview:()=>closed++,clearTimeout,setTimeout});
  vm.runInContext(source.slice(source.indexOf('let activePdfPreview = null;'),source.indexOf('function setDocumentPreviewRotation(')),context);
  vm.runInContext(`activePdfPreview = {zoom:${zoom},baseCssWidth:300}`,context);
  const start=(x,y)=>handlers.touchstart({touches:[{clientX:x,clientY:y}]});
  const end=(x,y)=>handlers.touchend({touches:[],changedTouches:[{clientX:x,clientY:y}]});
  return {handlers,start,end,closed:()=>closed,context};
}
test('a deliberate left swipe dismisses the PDF; vertical scrolling and zoomed panning do not',()=>{
  const left=gestures();left.start(300,200);left.end(140,208);assert.equal(left.closed(),1);
  const vertical=gestures();vertical.start(300,200);vertical.end(295,500);assert.equal(vertical.closed(),0);
  const diagonal=gestures();diagonal.start(300,200);diagonal.end(140,300);assert.equal(diagonal.closed(),0);
  const zoomed=gestures(2);zoomed.start(300,200);zoomed.end(140,208);assert.equal(zoomed.closed(),0);
  const cancelled=gestures();cancelled.start(300,200);cancelled.handlers.touchcancel();cancelled.end(140,208);assert.equal(cancelled.closed(),0);
});
test('pinching cannot accidentally trigger PDF dismissal',()=>{
  const h=gestures();h.start(300,200);
  h.handlers.touchstart({touches:[{clientX:300,clientY:200},{clientX:400,clientY:200}]});
  h.end(140,208);assert.equal(h.closed(),0);
});
test('vertical scrolling renders visible pages and neighbours while freeing distant canvases',async()=>{
  const rendered=[],released=[];
  const slots=Array.from({length:20},(_,index)=>{
    const canvas={width:600,height:800};
    return {offsetTop:index*500,dataset:{page:String(index+1),rendered:'true'},querySelector:()=>canvas,
      set textContent(value){released.push(index+1);},canvas};
  });
  const state={page:1,layout:{slots,queue:new Set(),tasks:new Set(),busy:false}};
  const stage={scrollTop:1100,clientHeight:600,addEventListener:()=>{}};
  const context=vm.createContext({activePdfPreview:state,pdfPreviewStage:stage,Number,Math,
    updatePdfPreviewControls:()=>{},renderPdfPreviewPage:async page=>rendered.push(page)});
  const start=source.indexOf('function schedulePdfPreviewPages()');
  const end=source.indexOf("pdfPreviewStage?.addEventListener('scroll'",start);
  vm.runInContext(source.slice(start,end),context);context.schedulePdfPreviewPages();
  while(state.layout.busy)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(state.page,3);assert.deepEqual(rendered,[3,4,5,2]);
  assert.equal(slots[19].canvas.width,0);assert.equal(slots[19].canvas.height,0);
  assert.ok(released.includes(20));assert.ok(!released.includes(3));
});
test('PDF controls use a continuous page stack without next/previous arrow buttons',()=>{
  assert.match(source,/id="pdf-preview-pages"/);
  assert.doesNotMatch(source,/id="pdf-preview-(previous|next)"/);
  assert.match(source,/pdfPreviewStage\?\.addEventListener\('scroll'/);
  assert.match(source,/for \(const task of current.layout.tasks\) task.cancel\(\)/);
});
