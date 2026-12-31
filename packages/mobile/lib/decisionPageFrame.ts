// How tall a decision's page is drawn on the phone (components/PageEmbed).
// The page's own screen scrolls; here it does not, so the frame takes the
// page's height. A page can answer with a height that is no use: one that
// grows with its frame, one that hides its own end, one with no end. Then the
// frame stops at a height that holds, and `cut` says the rest is not on show.

/** Past this a page is read on its own screen. */
export const MAX_PAGE_HEIGHT = 12_000;

/** A page sized in parts of the frame settles in a step or two; one still moving after these never will. */
const FRAME_STEPS = 3;

/** Pixels a page may run over before the reader is told. */
const SLACK = 8;

export type PageHeight = { height: number; cut: boolean };

/** Runs in the page: takes out what the decision around it draws, then reports the page's height as it changes. */
export const PAGE_HEIGHT_SCRIPT = `(function(){
  document.querySelectorAll('dk-answers').forEach(function(node){node.remove();});
  if(window.__decisionKit)document.querySelectorAll('main > h1, main > header > h1').forEach(function(node){node.style.display='none';});
  var height=0,sent='',steps=0,frame=window.innerHeight,width=window.innerWidth;
  function clipped(){
    return [document.body].concat([].slice.call(document.body.children)).some(function(el){
      return el.scrollHeight>el.clientHeight+${SLACK}&&getComputedStyle(el).overflowY!=='visible';
    });
  }
  function measure(){
    var now=Math.ceil(document.body.getBoundingClientRect().height);
    if(!(now>0))return;
    if(window.innerWidth!==width){width=window.innerWidth;steps=0;}
    else if(window.innerHeight!==frame&&now!==height)steps++;
    frame=window.innerHeight;
    if(steps<=${FRAME_STEPS})height=now;
    var message=JSON.stringify({type:'decision-height',height:height,cut:now>height+${SLACK}||clipped()});
    if(message!==sent){sent=message;window.ReactNativeWebView.postMessage(message);}
  }
  window.addEventListener('resize',measure);
  new ResizeObserver(measure).observe(document.body);
  measure();
})();true;`;

/** The height a page reported, kept to what the phone draws; null for any other message a page posts. */
export function readPageHeight(data: string): PageHeight | null {
  try {
    const value = JSON.parse(data);
    if (value?.type !== 'decision-height' || typeof value.height !== 'number' || !Number.isFinite(value.height) || value.height <= 0) return null;
    return { height: Math.min(value.height, MAX_PAGE_HEIGHT), cut: value.cut === true || value.height > MAX_PAGE_HEIGHT };
  } catch {
    return null;
  }
}
