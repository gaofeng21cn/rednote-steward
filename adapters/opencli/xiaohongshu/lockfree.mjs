export const LOCKFREE_INIT_SCRIPT = `(()=>{
  const getHidden=(()=>{try{return Object.getOwnPropertyDescriptor(Document.prototype,'hidden')?.get||Object.getOwnPropertyDescriptor(document,'hidden')?.get||null;}catch{return null;}})();
  const isOcc=()=>{try{return typeof getHidden==='function'?Boolean(getHidden.call(document)):false;}catch{return false;}};
  if(typeof window!=='undefined'&&!window.__stewardLockFreeInstalled){
    window.__stewardLockFreeInstalled=true;window.__stewardIsNativelyOccluded=isOcc;
    for(const [k,v] of [['visibilityState','visible'],['hidden',false],['webkitVisibilityState','visible'],['webkitHidden',false]])try{Object.defineProperty(Document.prototype,k,{configurable:true,enumerable:true,get:()=>v});}catch{}
    try{Document.prototype.hasFocus=()=>true;}catch{}
    const oRAF=window.requestAnimationFrame?.bind(window),oCAF=window.cancelAnimationFrame?.bind(window);
    if(oRAF){
      let seq=1;const pending=new Map();
      const cancel=e=>{e.done=true;if(e.r!==null&&oCAF)try{oCAF(e.r);}catch{}if(e.t!==null)clearTimeout(e.t);};
      window.requestAnimationFrame=cb=>{
        if(typeof cb!=='function')return oRAF(cb);
        const id=seq++,e={done:false,r:null,t:null};pending.set(id,e);
        const fire=ts=>{if(e.done)return;pending.delete(id);cancel(e);cb(typeof ts==='number'?ts:(typeof performance!=='undefined'?performance.now():Date.now()));};
        try{e.r=oRAF(fire);}catch{}
        e.t=setTimeout(()=>fire(typeof performance!=='undefined'?performance.now():Date.now()),24);
        return id;
      };
      window.cancelAnimationFrame=id=>{const e=pending.get(id);if(!e){if(oCAF)try{oCAF(id);}catch{}return;}pending.delete(id);cancel(e);};
    }
    if(isOcc())try{document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('focus'));}catch{}
  }
  const occluded=window?.__stewardIsNativelyOccluded?.()??isOcc();
  if(typeof document!=='undefined'&&document.head&&document.createElement){
    const ex=document.getElementById('__steward_lockfree_css');
    if(occluded&&!ex){const s=document.createElement('style');s.id='__steward_lockfree_css';s.textContent='*,*::before,*::after{transition-duration:0.001s!important;transition-delay:0s!important;animation-duration:0.001s!important;animation-delay:0s!important;}';document.head.appendChild(s);}
    else if(!occluded&&ex)ex.remove();
  }
  return{installed:true,nativelyOccluded:occluded};
})()`;

export async function pumpCompositorFrame(page) {
  if (!page || typeof page.cdp !== 'function') return false;
  try {
    await page.cdp('Page.captureScreenshot', { format: 'jpeg', quality: 10, clip: { x: 0, y: 0, width: 32, height: 32, scale: 1 } });
    return true;
  } catch { return false; }
}

export async function ensureLockFreePage(page, { force = false } = {}) {
  if (!page || typeof page.evaluate !== 'function' || (!force && typeof page.cdp !== 'function')) return null;
  let state = null;
  try { state = await page.evaluate(LOCKFREE_INIT_SCRIPT); } catch {}
  await pumpCompositorFrame(page);
  return state;
}
