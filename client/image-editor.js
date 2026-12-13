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
          drawText(ctx,step,output.width);
        }
        ctx.restore();
      }
    }
    return output;
  }
  const ICONS = {
    cancel:'<path d="m6 6 12 12M6 18 18 6"/>', done:'<path d="m5 12 4 4L19 6"/>',
    crop:'<path d="M6 3v15h15M3 6h15v15M3 3l18 18"/>',
    rotate:'<path d="M3 10a9 9 0 1 1 3 9M3 4v6h6"/><path d="M10 8h6v8h-6z"/>',
    pen:'<path d="m16 3 5 5L9 20l-6 1 1-6Z"/><path d="m14 5 5 5"/>',
    text:'<path d="M4 5h16M12 5v15M8 20h8"/>',
    undo:'<path d="m8 4-5 5 5 5M3 9h11a6 6 0 0 1 0 12"/>',
    reset:'<path d="M3 11a9 9 0 1 1 3 8M3 4v7h7"/>',
    colour:'<circle cx="12" cy="12" r="9"/><circle cx="8" cy="9" r="1"/><circle cx="13" cy="7" r="1"/><circle cx="17" cy="11" r="1"/><path d="M9 18c-2-4 5-5 6-1"/>',
    size:'<path d="M5 6h14M8 12h8M11 18h2"/>',
  };
  const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
  const iconButton = (action,label,extra='') => `<button type="button" data-edit="${action}" aria-label="${label}" title="${label}" ${extra}>${icon(action)}</button>`;

  function cropHit(rect, point, tolerance) {
    const left = Math.abs(point.x-rect.x)<=tolerance, right=Math.abs(point.x-rect.x-rect.width)<=tolerance;
    const top=Math.abs(point.y-rect.y)<=tolerance, bottom=Math.abs(point.y-rect.y-rect.height)<=tolerance;
    if(top&&left)return 'nw'; if(top&&right)return 'ne'; if(bottom&&left)return 'sw'; if(bottom&&right)return 'se';
    const insideX=point.x>=rect.x && point.x<=rect.x+rect.width, insideY=point.y>=rect.y && point.y<=rect.y+rect.height;
    if(insideX&&top)return 'n'; if(insideX&&bottom)return 's'; if(insideY&&left)return 'w'; if(insideY&&right)return 'e';
    return insideX&&insideY ? 'move' : 'new';
  }
  function adjustCrop(rect, start, point, action, width, height) {
    const dx=point.x-start.x, dy=point.y-start.y;
    if(action==='new')return cropBounds(start,point,width,height);
    if(action==='move')return {...rect,x:Math.round(clamp(rect.x+dx,0,width-rect.width)),y:Math.round(clamp(rect.y+dy,0,height-rect.height))};
    let x=rect.x,y=rect.y,right=x+rect.width,bottom=y+rect.height;
    const minimumX=Math.min(10,width),minimumY=Math.min(10,height);
    if(action.includes('w'))x=clamp(x+dx,0,right-minimumX);
    if(action.includes('e'))right=clamp(right+dx,x+minimumX,width);
    if(action.includes('n'))y=clamp(y+dy,0,bottom-minimumY);
    if(action.includes('s'))bottom=clamp(bottom+dy,y+minimumY,height);
    return {x:Math.round(x),y:Math.round(y),width:Math.round(right-x),height:Math.round(bottom-y)};
  }
  function textStep(text, color, size, width, height, position) {
    const value=String(text || '').trim().slice(0,160);
    if(!value)return null;
    return {type:'text',text:value,color,size,
      x:clamp(position?.x ?? (width-Math.min(width*.84,value.length*size*.55))/2,0,Math.max(0,width-size)),
      y:clamp(position?.y ?? (height-size)/2,0,Math.max(0,height-size))};
  }
  function drawText(ctx, step, width) {
    ctx.save();ctx.font=`700 ${step.size}px sans-serif`;ctx.textBaseline='top';ctx.lineWidth=Math.max(2,step.size*.07);
    ctx.strokeStyle='#000b';ctx.fillStyle=step.color;
    ctx.strokeText(step.text,step.x,step.y,Math.max(1,width-step.x));
    ctx.fillText(step.text,step.x,step.y,Math.max(1,width-step.x));ctx.restore();
  }
  async function open({src,onApply,onCancel,onError,canUse = () => true}) {
    if (!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(String(src))) {onError?.('This image format cannot be edited');return;}
    const overlay=document.createElement('section');
    overlay.className='image-editor-overlay';overlay.setAttribute('role','dialog');overlay.setAttribute('aria-modal','true');overlay.setAttribute('aria-label','Edit photo');
    overlay.innerHTML=`<header>${iconButton('cancel','Cancel image editing')}<strong>Edit photo</strong>${iconButton('done','Done','class="image-edit-done"')}</header>
      <div class="image-edit-tools" role="toolbar" aria-label="Photo editing tools">${iconButton('crop','Crop','aria-pressed="false"')}${iconButton('rotate','Rotate')}${iconButton('pen','Draw','aria-pressed="true"')}${iconButton('text','Add text','aria-pressed="false"')}${iconButton('undo','Undo','disabled')}${iconButton('reset','Reset','disabled')}</div>
      <div class="image-edit-options"><label aria-label="Colour">${icon('colour')}<input type="color" value="#f43f5e" aria-label="Drawing and text colour"></label><label aria-label="Size">${icon('size')}<input type="range" min="2" max="20" value="5" aria-label="Brush and text size"></label></div>
      <div class="image-edit-text" hidden><input type="text" maxlength="160" placeholder="Add text to the photo…" aria-label="Text to place on photo"></div>
      <div class="image-edit-stage"><canvas aria-label="Photo editing canvas"></canvas></div>
      <footer class="image-edit-footer"><div class="image-edit-hint" role="status">Loading photo…</div><button type="button" data-edit="apply-crop" class="image-edit-apply-crop" aria-label="Apply crop" title="Apply crop" disabled>${icon('done')}</button></footer>`;
    document.body.append(overlay);
    const canvas=overlay.querySelector('canvas'),hint=overlay.querySelector('[role="status"]'),tools=overlay.querySelector('.image-edit-tools');
    const input=overlay.querySelector('.image-edit-text input'),colour=overlay.querySelector('[type="color"]'),size=overlay.querySelector('[type="range"]'),cropButton=overlay.querySelector('[data-edit="apply-crop"]');
    const image=new Image(),steps=[];
    let source=null,frame=null,closed=false,busy=false,mode='pen',draft=null,crop=null,pendingText=null,textPosition=null;
    let origin=null,pointer=null,paintRequest=null,cropStart=null,cropAction=null,cropTouched=false,dragged=false;
    const priorFocus=document.activeElement;
    const available=()=>{if(canUse())return true;close();onError?.('This photo is no longer available');return false;};
    function close(){if(closed)return;closed=true;document.removeEventListener('keydown',onKey,true);cancelAnimationFrame(paintRequest);overlay.remove();image.src='';if(source)source.width=source.height=1;if(frame)frame.width=frame.height=1;canvas.width=canvas.height=1;steps.length=0;priorFocus?.focus?.({preventScroll:true});}
    function onKey(e){if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();close();onCancel?.();}}
    document.addEventListener('keydown',onKey,true);
    function updateControls(){
      tools.querySelector('[data-edit="undo"]').disabled=!(steps.length || pendingText);
      tools.querySelector('[data-edit="reset"]').disabled=!(steps.length || pendingText);
      cropButton.disabled=mode!=='crop' || !crop || crop.width<Math.min(10,canvas.width) || crop.height<Math.min(10,canvas.height);
    }
    function rebuild(){if(frame)frame.width=frame.height=1;frame=replay(source,steps);canvas.width=frame.width;canvas.height=frame.height;paint();updateControls();}
    function paint(){
      if(!frame||closed)return;
      const ctx=canvas.getContext('2d');ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(frame,0,0);
      if(draft){ctx.save();ctx.strokeStyle=draft.color;ctx.lineWidth=draft.width;ctx.lineCap=ctx.lineJoin='round';ctx.beginPath();draft.points.forEach((p,i)=>i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y));ctx.stroke();ctx.restore();}
      if(pendingText)drawText(ctx,pendingText,canvas.width);
      if(crop){
        const rect=canvas.getBoundingClientRect(),unit=canvas.width/Math.max(1,rect.width),handle=10*unit;
        ctx.save();ctx.fillStyle='#0007';ctx.beginPath();ctx.rect(0,0,canvas.width,canvas.height);ctx.rect(crop.x,crop.y,crop.width,crop.height);ctx.fill('evenodd');
        ctx.strokeStyle='#fff';ctx.lineWidth=Math.max(2,unit);ctx.strokeRect(crop.x,crop.y,crop.width,crop.height);
        ctx.lineWidth=3*unit;
        for(const [x,y,sx,sy] of [[crop.x,crop.y,1,1],[crop.x+crop.width,crop.y,-1,1],[crop.x,crop.y+crop.height,1,-1],[crop.x+crop.width,crop.y+crop.height,-1,-1]]){
          ctx.beginPath();ctx.moveTo(x,y+sy*handle);ctx.lineTo(x,y);ctx.lineTo(x+sx*handle,y);ctx.stroke();
        }
        ctx.globalAlpha=.45;ctx.lineWidth=unit;
        for(let i=1;i<=2;i++){ctx.beginPath();ctx.moveTo(crop.x+crop.width*i/3,crop.y);ctx.lineTo(crop.x+crop.width*i/3,crop.y+crop.height);ctx.moveTo(crop.x,crop.y+crop.height*i/3);ctx.lineTo(crop.x+crop.width,crop.y+crop.height*i/3);ctx.stroke();}
        ctx.restore();
      }
    }
    const schedulePaint=()=>{if(paintRequest)return;paintRequest=requestAnimationFrame(()=>{paintRequest=null;paint();});};
    const point=e=>{const r=canvas.getBoundingClientRect();return{x:clamp((e.clientX-r.left)*canvas.width/r.width,0,canvas.width),y:clamp((e.clientY-r.top)*canvas.height/r.height,0,canvas.height)};};
    function syncText(){
      if(!frame)return;
      pendingText=textStep(input.value,colour.value,Math.max(canvas.width,canvas.height)*(.025+Number(size.value)*.004),canvas.width,canvas.height,textPosition);
      updateControls();schedulePaint();
    }
    function push(step){if(steps.length>=80){hint.textContent='Undo or reset an edit before adding more.';return false;}steps.push(step);rebuild();return true;}
    function commitText(){
      if(mode==='text')syncText();
      if(!pendingText)return true;
      const step=pendingText;pendingText=null;
      if(!push(step)){pendingText=step;return false;}
      input.value='';textPosition=null;return true;
    }
    function commitCrop(){if(!crop)return true;if(crop.width<Math.min(10,canvas.width)||crop.height<Math.min(10,canvas.height)){hint.textContent='Drag a wider crop box before applying.';return false;}const step={type:'crop',...crop};crop=null;if(!push(step)){crop={x:step.x,y:step.y,width:step.width,height:step.height};return false;}return true;}
    function setMode(next){
      if(next===mode)return; // Re-tapping Crop keeps the active box.
      if(!commitText() || !commitCrop())return;
      mode=next;draft=null;
      if(mode==='crop'){crop={x:0,y:0,width:canvas.width,height:canvas.height};cropTouched=false;}
      overlay.classList.toggle('is-cropping',mode==='crop');
      for(const b of tools.querySelectorAll('[data-edit="pen"],[data-edit="text"],[data-edit="crop"]'))b.setAttribute('aria-pressed',String(b.dataset.edit===mode));
      overlay.querySelector('.image-edit-text').hidden=mode!=='text';
      hint.textContent=mode==='crop'?'Drag to select; use the corners to resize or drag inside to move.':mode==='text'?'Your text is previewed on the photo. Tap or drag it to reposition.':'Draw on the photo. Undo removes your last edit.';
      paint();updateControls();
    }
    input.addEventListener('input',syncText);
    colour.addEventListener('input',()=>{if(mode==='text')syncText();});
    size.addEventListener('input',()=>{if(mode==='text')syncText();});
    canvas.addEventListener('pointerdown',e=>{
      if(!frame||busy||pointer!==null||!available())return;
      e.preventDefault();pointer=e.pointerId;canvas.setPointerCapture(pointer);origin=point(e);dragged=false;
      if(mode==='pen')draft={type:'pen',color:colour.value,width:Math.max(canvas.width,canvas.height)*Number(size.value)/1000,points:[origin]};
      if(mode==='crop'){
        cropStart={...crop};const tolerance=22*canvas.width/Math.max(1,canvas.getBoundingClientRect().width);
        cropAction=cropHit(cropStart,origin,tolerance);
        if(!cropTouched && cropAction==='move')cropAction='new';
      }
      if(mode==='text'){input.blur();textPosition=origin;syncText();}
    });
    canvas.addEventListener('pointermove',e=>{
      if(e.pointerId!==pointer||!origin)return;
      e.preventDefault();const p=point(e),rect=canvas.getBoundingClientRect();
      if(Math.hypot(p.x-origin.x,p.y-origin.y)>3*canvas.width/Math.max(1,rect.width))dragged=true;
      if(mode==='crop'&&dragged){crop=adjustCrop(cropStart,origin,p,cropAction,canvas.width,canvas.height);cropTouched=true;}
      else if(mode==='text'&&dragged){textPosition=p;syncText();}
      else if(draft&&draft.points.length<10000)draft.points.push(p);
      schedulePaint();
    });
    function finish(e){
      if(e.pointerId!==pointer)return;
      if(e.type==='pointercancel'){draft=null;if(mode==='crop')crop=cropStart;}
      else if(draft){const step=draft;draft=null;push(step);}
      pointer=null;origin=null;cropStart=null;paint();updateControls();
    }
    canvas.addEventListener('pointerup',finish);canvas.addEventListener('pointercancel',finish);
    overlay.addEventListener('click',async e=>{
      const action=e.target.closest('[data-edit]')?.dataset.edit;if(!action||busy)return;
      if(action==='cancel'){close();onCancel?.();return;}if(!frame)return;
      if(['crop','pen','text'].includes(action)){setMode(action);return;}
      if(action==='rotate'){if(commitText()&&commitCrop()){push({type:'rotate'});if(mode==='crop'){crop={x:0,y:0,width:canvas.width,height:canvas.height};cropTouched=false;paint();}}}
      if(action==='apply-crop'&&crop){if(commitCrop())setMode('pen');}
      if(action==='undo'){
        if(pendingText){pendingText=null;input.value='';textPosition=null;}
        else steps.pop();
        crop=null;rebuild();if(mode==='crop'){crop={x:0,y:0,width:canvas.width,height:canvas.height};cropTouched=false;paint();updateControls();}
      }
      if(action==='reset'){steps.length=0;pendingText=null;input.value='';textPosition=null;crop=null;mode='reset';rebuild();setMode('pen');}
      if(action==='done'){
        if(!available())return;
        input.blur();if(!commitText()||!commitCrop())return;
        busy=true;overlay.querySelector('[data-edit="done"]').disabled=true;
        try{const result=steps.length?frame.toDataURL(src.startsWith('data:image/png;')?'image/png':'image/jpeg',.92):src;if(!available())return;close();await onApply(result);}
        catch(_){if(!closed){busy=false;overlay.querySelector('[data-edit="done"]').disabled=false;hint.textContent='Could not apply edits. Try again.';}else onError?.('Could not prepare the edited photo');}
      }
    });
    try{
      await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=reject;image.src=src;});if(closed)return;
      if(!image.naturalWidth||!image.naturalHeight)throw new Error('empty');
      const ratio=Math.min(1,2048/Math.max(image.naturalWidth,image.naturalHeight));source=document.createElement('canvas');source.width=Math.max(1,Math.round(image.naturalWidth*ratio));source.height=Math.max(1,Math.round(image.naturalHeight*ratio));source.getContext('2d').drawImage(image,0,0,source.width,source.height);
      rebuild();hint.textContent='Draw on the photo. Undo removes your last edit.';overlay.querySelector('[data-edit="done"]').focus();
    }catch(_){close();onError?.('Could not open this photo for editing');}
    return {close};
  }
  const api={open,cropBounds,cropHit,adjustCrop,textStep,replay,icon};if(typeof module==='object'&&module.exports)module.exports=api;else root.VaultlixImageEditor=api;
})(typeof window==='object'?window:globalThis);
