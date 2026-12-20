const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
function harness(){
 const classes=new Set(),events={},timers=new Map(),overlays=[{inert:false,contains:node=>node==='button',setAttribute(){},removeAttribute(){}}];let serial=0;
 const root={querySelectorAll:()=>overlays,classList:{add:k=>classes.add(k),remove:k=>classes.delete(k),contains:k=>classes.has(k)},addEventListener:(e,f)=>events[e]=f,removeEventListener:e=>delete events[e]};
 const document={activeElement:null};const ctx={document,setTimeout:fn=>{const id=++serial;timers.set(id,fn);return id;},clearTimeout:id=>timers.delete(id)};
 vm.runInNewContext(fs.readFileSync(require.resolve('../client/nexa-video-controls.js'),'utf8').replace('export function','function')+';this.create=createVideoCallControls;',ctx);
 const controls=ctx.create(root);return {controls,events,classes,document,overlays,timers,tick(){const f=[...timers.values()][0];timers.clear();f?.();},tap(button=false){events.click({target:{closest:()=>button?{}:null}});}};
}
test('controls auto-hide, tap reveals them, and End/mute taps keep them visible',()=>{
 const h=harness();h.tick();assert.ok(h.classes.has('controls-hidden'));assert.equal(h.overlays[0].inert,true);h.tap();assert.equal(h.classes.has('controls-hidden'),false);assert.equal(h.overlays[0].inert,false);h.tap(true);assert.equal(h.classes.has('controls-hidden'),false);h.controls.destroy();assert.equal(h.timers.size,0);
});
test('keyboard-focused call controls never disappear mid-interaction',()=>{
 const h=harness();h.document.activeElement='button';h.events.keydown({target:{tagName:'BUTTON'},key:'Tab'});h.tick();assert.equal(h.classes.has('controls-hidden'),false);h.document.activeElement=null;h.tick();assert.equal(h.classes.has('controls-hidden'),true);h.controls.destroy();assert.equal(Object.keys(h.events).length,0);assert.equal(h.overlays[0].inert,false);
});

test('touch-focused buttons still auto-hide; pointer focus does not cancel a reveal tap',()=>{const h=harness();h.events.pointerdown();h.document.activeElement='button';h.tap(true);h.tick();assert.equal(h.classes.has('controls-hidden'),true);h.events.focusin();h.tap();assert.equal(h.classes.has('controls-hidden'),false);h.controls.destroy();});
