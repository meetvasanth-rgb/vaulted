/* Local photo editor. Only the explicitly applied result enters the existing
 * encrypted send flow; the original attachment is never overwritten. */
(function(root) {
  'use strict';
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  function cropBounds(a, b, width, height) {
    const x = Math.floor(clamp(Math.min(a.x,b.x), 0, width - 1));
    const y = Math.floor(clamp(Math.min(a.y,b.y), 0, height - 1));
    return {x,y,width:Math.max(1,Math.round(clamp(Math.max(a.x,b.x),x+1,width)-x)),height:Math.max(1,Math.round(clamp(Math.max(a.y,b.y),y+1,height)-y))};
  }
  function replay(source, steps, createCanvas = () => document.createElement('canvas')) {
    let output = createCanvas(); output.width=source.width; output.height=source.height;
    output.getContext('2d').drawImage(source,0,0);
    for (const step of steps) {
      if (step.type === 'rotate' || step.type === 'crop') {
        const next=createCanvas(); next.width=step.type==='rotate'?output.height:step.width; next.height=step.type==='rotate'?output.width:step.height;
        const ctx=next.getContext('2d');
        if (step.type==='rotate') {ctx.translate(next.width,0);ctx.rotate(Math.PI/2);ctx.drawImage(output,0,0);}
        else ctx.drawImage(output,step.x,step.y,step.width,step.height,0,0,step.width,step.height);
        output.width=output.height=1; output=next;
      } else {
        const ctx=output.getContext('2d'); ctx.save(); ctx.strokeStyle=ctx.fillStyle=step.color;ctx.lineCap=ctx.lineJoin='round';
        if (step.type==='pen') {
          ctx.lineWidth=step.width;ctx.beginPath();
          step.points.forEach((p,i) => i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y));
          if(step.points.length===1){ctx.lineTo(step.points[0].x+.1,step.points[0].y+.1);}ctx.stroke();
        } else if (step.type==='text') {
          ctx.font=`700 ${step.size}px sans-serif`;ctx.textBaseline='top';ctx.lineWidth=Math.max(2,step.size*.07);ctx.strokeStyle='#0009';
          ctx.strokeText(step.text,step.x,step.y,Math.max(1,output.width-step.x));ctx.fillText(step.text,step.x,step.y,Math.max(1,output.width-step.x));
        }
        ctx.restore();
      }
    }
    return output;
  }
  async function open({src,onApply,onCancel,onError,canUse = () => true}) {
    if (!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(String(src))) {onError?.('This image format cannot be edited');return;}
    const overlay=document.createElement('section');overlay.className='image-editor-overlay';overlay.setAttribute('role','dialog');overlay.setAttribute('aria-modal','true');overlay.setAttribute('aria-label','Edit photo');
    overlay.innerHTML=`<header><button type="button" data-edit="cancel" aria-label="Cancel image editing">Cancel</button><strong>Edit photo</strong><button type="button" data-edit="done" class="image-edit-done">Done</button></header><div class="image-edit-tools" role="toolbar" aria-label="Photo editing tools"><button type="button" data-edit="crop">Crop</button><button type="button" data-edit="rotate">Rotate</button><button type="button" data-edit="pen" aria-pressed="true">Draw</button><button type="button" data-edit="text" aria-pressed="false">Text</button><button type="button" data-edit="undo" disabled>Undo</button><button type="button" data-edit="reset" disabled>Reset</button></div><div class="image-edit-options"><label>Colour <input type="color" value="#f43f5e" aria-label="Drawing and text colour"></label><label>Size <input type="range" min="2" max="20" value="5" aria-label="Brush size"></label></div><div class="image-edit-text" hidden><input type="text" maxlength="160" placeholder="Type text, then tap the photo" aria-label="Text to place on photo"></div><div class="image-edit-stage"><canvas aria-label="Photo editing canvas"></canvas></div><div class="image-edit-hint" role="status">Loading photo…</div><button type="button" data-edit="apply-crop" class="image-edit-apply-crop" hidden>Apply crop</button>`;
    document.body.append(overlay);
    const canvas=overlay.querySelector('canvas'),hint=overlay.querySelector('[role="status"]'),tools=overlay.querySelector('.image-edit-tools'),cropButton=overlay.querySelector('[data-edit="apply-crop"]');
    const image=new Image(),steps=[]; let source=null,frame=null,closed=false,busy=false,mode='pen',draft=null,crop=null,origin=null,pointer=null,paintRequest=null;
    const priorFocus=document.activeElement;
    const available=()=>{if(canUse())return true;close();onError?.('This photo is no longer available');return false;};
    function close(){if(closed)return;closed=true;document.removeEventListener('keydown',onKey,true);cancelAnimationFrame(paintRequest);overlay.remove();image.src='';if(source)source.width=source.height=1;if(frame)frame.width=frame.height=1;canvas.width=canvas.height=1;steps.length=0;priorFocus?.focus?.({preventScroll:true});}
    function onKey(e){if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();close();onCancel?.();}}
    document.addEventListener('keydown',onKey,true);
    function rebuild(){if(frame)frame.width=frame.height=1;frame=replay(source,steps);canvas.width=frame.width;canvas.height=frame.height;paint();tools.querySelector('[data-edit="undo"]').disabled=tools.querySelector('[data-edit="reset"]').disabled=!steps.length;}
    function paint(){if(!frame||closed)return;const ctx=canvas.getContext('2d');ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(frame,0,0);
      if(draft){ctx.save();ctx.strokeStyle=draft.color;ctx.lineWidth=draft.width;ctx.lineCap=ctx.lineJoin='round';ctx.beginPath();draft.points.forEach((p,i)=>i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y));ctx.stroke();ctx.restore();}
      if(crop){ctx.save();ctx.fillStyle='#0007';ctx.beginPath();ctx.rect(0,0,canvas.width,canvas.height);ctx.rect(crop.x,crop.y,crop.width,crop.height);ctx.fill('evenodd');ctx.strokeStyle='#fff';ctx.lineWidth=Math.max(2,canvas.width/500);ctx.strokeRect(crop.x,crop.y,crop.width,crop.height);ctx.restore();}}
    const schedulePaint=()=>{if(paintRequest)return;paintRequest=requestAnimationFrame(()=>{paintRequest=null;paint();});};
    const point=e=>{const r=canvas.getBoundingClientRect();return{x:clamp((e.clientX-r.left)*canvas.width/r.width,0,canvas.width),y:clamp((e.clientY-r.top)*canvas.height/r.height,0,canvas.height)};};
    function setMode(next){mode=next;draft=null;crop=null;cropButton.hidden=true;paint();for(const b of tools.querySelectorAll('[data-edit="pen"],[data-edit="text"],[data-edit="crop"]'))b.setAttribute('aria-pressed',String(b.dataset.edit===mode));overlay.querySelector('.image-edit-text').hidden=mode!=='text';hint.textContent=mode==='crop'?'Drag across the photo to choose a crop.':mode==='text'?'Type your text, then tap the photo to place it.':'Draw on the photo. Undo removes your last edit.';}
    function push(step){if(steps.length>=80){hint.textContent='Undo or reset an edit before adding more.';return;}steps.push(step);rebuild();}
    canvas.addEventListener('pointerdown',e=>{if(!frame||busy||pointer!==null||!available())return;e.preventDefault();pointer=e.pointerId;canvas.setPointerCapture(pointer);origin=point(e);const color=overlay.querySelector('[type="color"]').value;
      if(mode==='pen'){draft={type:'pen',color,width:Math.max(canvas.width,canvas.height)*Number(overlay.querySelector('[type="range"]').value)/1000,points:[origin]};}
      if(mode==='text'){const input=overlay.querySelector('.image-edit-text input');const text=input.value.trim();if(text)push({type:'text',text,color,x:origin.x,y:origin.y,size:Math.max(canvas.width,canvas.height)*.045});else input.focus();}
    });
    canvas.addEventListener('pointermove',e=>{if(e.pointerId!==pointer||!origin)return;e.preventDefault();const p=point(e);if(mode==='crop'){crop=cropBounds(origin,p,canvas.width,canvas.height);cropButton.hidden=crop.width<10||crop.height<10;}else if(draft&&draft.points.length<10000)draft.points.push(p);schedulePaint();});
    function finish(e){if(e.pointerId!==pointer)return;if(e.type==='pointercancel'){draft=null;}else if(draft){push(draft);draft=null;}pointer=null;origin=null;paint();}
    canvas.addEventListener('pointerup',finish);canvas.addEventListener('pointercancel',finish);
    overlay.addEventListener('click',async e=>{const action=e.target.closest('[data-edit]')?.dataset.edit;if(!action||busy)return;
      if(action==='cancel'){close();onCancel?.();return;}if(!frame)return;
      if(['crop','pen','text'].includes(action)){setMode(action);return;}
      if(action==='rotate'){crop=null;cropButton.hidden=true;push({type:'rotate'});}
      if(action==='apply-crop'&&crop){const bounds={...crop};crop=null;cropButton.hidden=true;push({type:'crop',...bounds});setMode('pen');}
      if(action==='undo'){steps.pop();crop=null;cropButton.hidden=true;rebuild();}
      if(action==='reset'){steps.length=0;setMode('pen');rebuild();}
      if(action==='done'){
        if(!available())return;if(crop){hint.textContent='Apply your crop or choose Draw before continuing.';return;}busy=true;overlay.querySelector('[data-edit="done"]').disabled=true;
        try{const result=steps.length?frame.toDataURL(src.startsWith('data:image/png;')?'image/png':'image/jpeg',.92):src;if(!available())return;close();await onApply(result);}catch(_){if(!closed){busy=false;overlay.querySelector('[data-edit="done"]').disabled=false;hint.textContent='Could not apply edits. Try again.';}else onError?.('Could not prepare the edited photo');}
      }
    });
    try{await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=reject;image.src=src;});if(closed)return;if(!image.naturalWidth||!image.naturalHeight)throw new Error('empty');const ratio=Math.min(1,2048/Math.max(image.naturalWidth,image.naturalHeight));source=document.createElement('canvas');source.width=Math.max(1,Math.round(image.naturalWidth*ratio));source.height=Math.max(1,Math.round(image.naturalHeight*ratio));source.getContext('2d').drawImage(image,0,0,source.width,source.height);rebuild();setMode('pen');overlay.querySelector('[data-edit="done"]').focus();}catch(_){close();onError?.('Could not open this photo for editing');}
    return {close};
  }
  const api={open,cropBounds,replay};if(typeof module==='object'&&module.exports)module.exports=api;else root.VaultlixImageEditor=api;
})(typeof window==='object'?window:globalThis);
