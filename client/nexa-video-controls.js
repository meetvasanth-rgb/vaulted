// Touch-to-reveal call controls, with keyboard focus protected from auto-hide.
export function createVideoCallControls(root,{delay=3500}={}){
 let timer,keyboardMode=false;
 const overlays=[...root.querySelectorAll('[data-video-overlay]')];
 const focused=()=>keyboardMode&&overlays.some(node=>node.contains(document.activeElement));
 function hide(){clearTimeout(timer);if(focused()){schedule();return;}root.classList.add('controls-hidden');for(const node of overlays){node.inert=true;node.setAttribute('aria-hidden','true');}}
 function schedule(){clearTimeout(timer);timer=setTimeout(hide,delay);}
 function show(){root.classList.remove('controls-hidden');for(const node of overlays){node.inert=false;node.removeAttribute('aria-hidden');}schedule();}
 function click(event){if(event.target.closest('button')){show();return;}if(root.classList.contains('controls-hidden'))show();else hide();}
 function keydown(event){keyboardMode=true;if(event.target.tagName==='VIDEO'&&['Enter',' '].includes(event.key)){event.preventDefault();if(root.classList.contains('controls-hidden'))show();else hide();}else show();}
 function pointerdown(){keyboardMode=false;}
 function focusin(){if(keyboardMode)show();}
 root.addEventListener('click',click);root.addEventListener('keydown',keydown);root.addEventListener('pointerdown',pointerdown);root.addEventListener('focusin',focusin);show();
 return {show,destroy(){clearTimeout(timer);root.removeEventListener('click',click);root.removeEventListener('keydown',keydown);root.removeEventListener('focusin',focusin);root.removeEventListener('pointerdown',pointerdown);root.classList.remove('controls-hidden');for(const node of overlays){node.inert=false;node.removeAttribute('aria-hidden');}}};
}
