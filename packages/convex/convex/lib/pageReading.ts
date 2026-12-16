// A published page as a read-later app keeps it.
//
// The Readwise extension saves a page by sending document.documentElement's
// HTML to Readwise, whose parser keeps prose and drops everything that reads
// as short or decorative: a page's stat tiles, grids, bar rows, chips and
// unlabelled charts. Before it reads the page it adds the class
// readwise-extension-active to <html>, and only then, after messaging its
// background page, serializes. This script answers that class:
//
// - It writes a reading copy of the page as drawn (grids as tables, rows as
//   lines, charts as self-contained SVG with a caption, headings kept) into a
//   <template id="__cc_read">. A template is never drawn and the page's own
//   queries never see it, but its contents are in the serialized HTML, and
//   Readwise keeps them.
// - It hides every other child of <body> from Readwise with an inline
//   visibility:hidden, the one signal its parser honours (it never applies
//   stylesheets), and a !important rule keeps them visible on screen, so
//   nothing a person sees changes.
// - When the extension deactivates and takes the class away, both go.
//
// Nothing runs for a visitor without the extension, and nothing runs inside
// a frame (an embed in codecast), where the extension never reads.
export const PAGE_READING_SCRIPT = String.raw`<script>(function(){
  if(window.__ccReading||!document.body||!window.MutationObserver||!document.createElement("template").content)return;
  window.__ccReading=1;
  try{if(window.top!==window)return;}catch(e){return;}
  var R="__cc_read",ACTIVE="readwise-extension-active",MARK="data-cc-rh";
  var SKIP={SCRIPT:1,STYLE:1,NOSCRIPT:1,TEMPLATE:1,LINK:1,META:1,BUTTON:1,INPUT:1,SELECT:1,TEXTAREA:1,OPTION:1,IFRAME:1,OBJECT:1,EMBED:1,VIDEO:1,AUDIO:1,DIALOG:1,"CC-LIVE":1};
  var PASS={P:1,H1:1,H2:1,H3:1,H4:1,H5:1,H6:1,BLOCKQUOTE:1,PRE:1};
  var INLINE_KEEP={B:"b",STRONG:"strong",I:"i",EM:"em",CODE:"code",KBD:"kbd",SUB:"sub",SUP:"sup",MARK:"mark",S:"s",DEL:"del",INS:"ins",Q:"q",ABBR:"abbr",SMALL:"small"};
  var cs=function(el){return getComputedStyle(el);};
  var gone=function(el,s){return s.display==="none"||s.visibility==="hidden"||s.visibility==="collapse";};
  var isBlock=function(s){return !/^inline/.test(s.display)&&s.display!=="contents";};
  var ownText=function(el){return (el.textContent||"").replace(/\s+/g," ").trim();};
  var mk=function(tag,text){var e=document.createElement(tag);if(text!=null)e.textContent=text;return e;};
  var url=function(h){try{var u=new URL(h,location.href);return /^(https?|mailto):$/.test(u.protocol)&&!(u.origin===location.origin&&u.pathname===location.pathname)?u.href:"";}catch(e){return "";}};
  var SEP=" · ";
  // Pictures big enough to be content, not icons.
  var MEDIA={IMG:1,svg:1,SVG:1,CANVAS:1};
  var bigMedia=function(c){var b=c.getBoundingClientRect();return b.width>=48&&b.height>=32;};
  var hasMedia=function(el){var m=el.querySelectorAll("img,svg,canvas");for(var i=0;i<m.length;i++)if(bigMedia(m[i]))return true;return false;};
  // A block that carries something: words or a picture. An empty block is
  // decoration (a bar's fill, a rule, a dot) and never splits a line.
  var solid=function(c,s){
    if(MEDIA[c.tagName])return bigMedia(c);
    if(s.display==="contents")return hasBlockChild(c);
    return (isBlock(s)||c.tagName==="TABLE"||c.tagName==="FIGURE")&&(/\S/.test(c.textContent)||hasMedia(c));
  };
  // One node of inline content, as a reader keeps it: text, emphasis and
  // links; a block inside it becomes a separator so its words never run together.
  var one=function(c,to,bw){
    if(c.nodeType===3){to.appendChild(document.createTextNode(c.nodeValue.replace(/\s+/g," ")));return;}
    if(c.nodeType!==1||SKIP[c.tagName]||(c.id&&c.id.indexOf("__cc_")===0))return;
    var s=cs(c);if(gone(c,s))return;
    var t=c.tagName;
    if(t==="BR"){to.appendChild(mk("br"));return;}
    if(!MEDIA[t]&&!/\S/.test(c.textContent))return;
    if(t==="IMG"){var alt=c.getAttribute("alt");if(alt)to.appendChild(document.createTextNode(alt));return;}
    if(t==="svg"||t==="SVG"||t==="CANVAS"){var lab=c.getAttribute("aria-label");if(lab)to.appendChild(document.createTextNode(lab));return;}
    var blk=isBlock(s)&&t!=="A";
    if(blk&&/\S/.test(to.textContent))to.appendChild(document.createTextNode(SEP));
    else if((/^inline-/.test(s.display)||isBlock(s))&&/\S$/.test(to.textContent))to.appendChild(document.createTextNode(" "));
    var dest=to;
    if(t==="A"){var h=url(c.getAttribute("href")||"");if(h){dest=mk("a");dest.href=h;to.appendChild(dest);}}
    else if(INLINE_KEEP[t]){dest=mk(INLINE_KEEP[t]);to.appendChild(dest);}
    else if(+s.fontWeight>=600&&bw<600&&!blk){dest=mk("strong");to.appendChild(dest);}
    else if(s.fontStyle==="italic"&&!blk){dest=mk("em");to.appendChild(dest);}
    for(var k=c.firstChild;k;k=k.nextSibling)if(!shut(c)||k.tagName==="SUMMARY")one(k,dest,+s.fontWeight>=600?700:bw);
    if(blk&&/\S/.test(dest.textContent))to.appendChild(document.createTextNode(SEP));
  };
  // A closed <details> is read open when the page has a few (notes, a
  // method); a page with many (a drill-down per row) keeps only each summary.
  var manyDetails=false;
  var shut=function(el){return manyDetails&&el.tagName==="DETAILS"&&!el.open;};
  var tidy=function(into){
    into.normalize();
    var f=into.firstChild,l;
    while(f&&f.nodeType===3&&/^[\s\u00b7]*$/.test(f.nodeValue)){into.removeChild(f);f=into.firstChild;}
    l=into.lastChild;
    while(l&&l.nodeType===3&&/^[\s\u00b7]*$/.test(l.nodeValue)){into.removeChild(l);l=into.lastChild;}
    if(f&&f.nodeType===3)f.nodeValue=f.nodeValue.replace(/^[\s\u00b7]+/,"");
    if(l&&l.nodeType===3)l.nodeValue=l.nodeValue.replace(/[\s\u00b7]+$/,"");
    var w=document.createTreeWalker(into,4),n;
    while((n=w.nextNode()))n.nodeValue=n.nodeValue.replace(/( \u00b7 )(\s*\u00b7\s*)+/g," \u00b7 ");
    return into;
  };
  var inline=function(el,into){
    var bw=+cs(el).fontWeight||400;
    for(var c=el.firstChild;c;c=c.nextSibling)one(c,into,bw);
    return tidy(into);
  };
  var hasBlockChild=function(el){
    for(var c=el.firstElementChild;c;c=c.nextElementSibling){
      if(SKIP[c.tagName])continue;var s=cs(c);if(gone(c,s))continue;
      if(solid(c,s))return true;
    }return false;
  };
  // A chart a reader can draw: shapes with their colours written out and
  // rects as paths (Readwise's stylesheet sizes every rect to height:auto).
  // Its text stays, since Readwise drops an <svg> without any, though it
  // never draws it; the chart's label goes in the caption.
  var svgCopy=function(svg){
    var b=svg.getBoundingClientRect();if(b.width<48||b.height<32)return null;
    var NS="http://www.w3.org/2000/svg",out=document.createElementNS(NS,"svg");
    var vb=svg.getAttribute("viewBox");out.setAttribute("viewBox",vb||("0 0 "+Math.round(b.width)+" "+Math.round(b.height)));
    out.setAttribute("width",Math.round(b.width));out.setAttribute("height",Math.round(b.height));
    var PROPS=["fill","stroke","stroke-width","stroke-dasharray","opacity","fill-opacity","stroke-opacity","stroke-linecap","stroke-linejoin"];
    var DEFAULTS={stroke:"none","stroke-width":"1px","stroke-dasharray":"none",opacity:"1","fill-opacity":"1","stroke-opacity":"1","stroke-linecap":"butt","stroke-linejoin":"miter"};
    var shapes=0;
    var copy=function(n,to){
      for(var c=n.firstElementChild;c;c=c.nextElementSibling){
        var t=c.tagName.toLowerCase(),s;
        if(t==="title"||t==="desc"||t==="style"||t==="script"||t==="foreignobject"||t==="defs"||t==="clippath"||t==="mask"||t==="marker"||t==="pattern"||t==="lineargradient"||t==="radialgradient"||t==="symbol")continue;
        s=cs(c);if(gone(c,s))continue;
        var e;
        if(t==="g"||t==="a"){e=document.createElementNS(NS,"g");var tf=c.getAttribute("transform");if(tf)e.setAttribute("transform",tf);copy(c,e);if(e.firstChild)to.appendChild(e);continue;}
        if(t==="rect"){var x=+c.getAttribute("x")||0,y=+c.getAttribute("y")||0,w=c.width.baseVal.value,h=c.height.baseVal.value;
          if(!(w>0&&h>0))continue;e=document.createElementNS(NS,"path");e.setAttribute("d","M"+x+" "+y+"h"+w+"v"+h+"h"+(-w)+"z");}
        else if(t==="path"||t==="line"||t==="circle"||t==="ellipse"||t==="polyline"||t==="polygon"||t==="text"){
          e=document.createElementNS(NS,t);
          ["d","x1","y1","x2","y2","cx","cy","r","rx","ry","points","x","y","dx","dy","text-anchor"].forEach(function(a){var v=c.getAttribute(a);if(v!=null)e.setAttribute(a,v);});
          if(t==="text"){var tx=ownText(c);if(!tx)continue;e.textContent=tx;e.setAttribute("font-size",s.fontSize);if(s.textAnchor&&s.textAnchor!=="start")e.setAttribute("text-anchor",s.textAnchor);}}
        else continue;
        var tf2=c.getAttribute("transform");if(tf2)e.setAttribute("transform",tf2);
        PROPS.forEach(function(p){var v=s.getPropertyValue(p);if(v&&DEFAULTS[p]!==v)e.setAttribute(p,v);});
        to.appendChild(e);shapes++;
      }
    };
    copy(svg,out);
    return shapes?out:null;
  };
  var svgWords=function(svg){
    var lab=svg.getAttribute("aria-label")||"";
    var tt=svg.querySelector("title");if(!lab&&tt)lab=ownText(tt);
    var lb=svg.getAttribute("aria-labelledby");if(!lab&&lb){var le=document.getElementById(lb);if(le)lab=ownText(le);}
    var texts=[];[].forEach.call(svg.querySelectorAll("text"),function(t){var w=ownText(t);if(w)texts.push(w);});
    return {label:lab,texts:texts};
  };
  var figure=function(media,captionText,extra){
    var f=mk("figure");if(media)f.appendChild(media);
    var parts=[];if(captionText)parts.push(captionText);if(extra)parts.push(extra);
    if(parts.length)f.appendChild(mk("figcaption",parts.join(" — ")));
    return f;
  };
  var shortLeaf=function(el){return !MEDIA[el.tagName]&&ownText(el).length<=60&&!hasMedia(el)&&!el.querySelector("p,h1,h2,h3,h4,h5,h6,ul,ol,dl,table,pre,blockquote,figure");};
  // A grid of at least two rows of short cells, which reads as a table.
  var gridRows=function(el){var n=gridCols(cs(el)),kids=visKids(el);if(n<2||kids.length<n*2||!kids.every(shortLeaf))return null;
    var rws=[];for(var i=0;i<kids.length;i+=n)rws.push(kids.slice(i,i+n));return rws;};
  // What block() writes as its own structure: never flattened into a line.
  var OWN={TABLE:1,FIGURE:1,DETAILS:1,UL:1,OL:1,DL:1,HR:1};
  // A row of a few short pieces (a label, a value, a chip) reads as one line.
  var rowLike=function(el){if(PASS[el.tagName]||MEDIA[el.tagName]||OWN[el.tagName]||gridRows(el))return false;
    var k=visKids(el).filter(function(c){return solid(c,cs(c));}),all=ownText(el).length;
    if(!k.length||k.length>8||all>200||!k.every(shortLeaf))return false;
    return k.length>=2||all>ownText(k[0]).length;};
  var gridCols=function(s){
    if(!/grid/.test(s.display))return 0;
    var t=s.gridTemplateColumns;if(!t||t==="none")return 0;
    return t.split(/\s+(?![^(]*\))/).filter(Boolean).length;
  };
  var visKids=function(el){var a=[];for(var c=el.firstElementChild;c;c=c.nextElementSibling){if(SKIP[c.tagName])continue;var s=cs(c);if(gone(c,s))continue;if(s.display==="contents"){a=a.concat(visKids(c));continue;}a.push(c);}return a;};
  var table=function(rows,headFirst,caption){
    var tb=mk("table");if(caption)tb.appendChild(mk("caption",caption));
    var body=mk("tbody");
    rows.forEach(function(r,i){
      var tr=mk("tr");
      r.forEach(function(cell){var td=mk(headFirst&&i===0?"th":"td");if(cell)inline(cell,td);tr.appendChild(td);});
      if(headFirst&&i===0){var th=mk("thead");th.appendChild(tr);tb.appendChild(th);}else body.appendChild(tr);
    });
    tb.appendChild(body);return tb;
  };
  var looksHead=function(cells){return cells.length>1&&cells.every(function(c){var s=cs(c);return c.tagName==="TH"||+s.fontWeight>=600||s.textTransform==="uppercase";});};
  var out;
  var push=function(n){if(n&&(n.nodeName!=="P"||/\S/.test(n.textContent)))out.appendChild(n);};
  var para=function(el){var tag="p",s=cs(el),root=parseFloat(cs(document.documentElement).fontSize)||16,fs=parseFloat(s.fontSize)||root,txt=ownText(el);
    if(txt.length<=120&&/[^\W\d_]{2,}\S*\s+\S*[^\W\d_]{2,}/.test(txt)&&+s.fontWeight>=600&&fs>=root*1.15)tag=fs>=root*1.6?"h2":"h3";
    return inline(el,mk(tag));};
  var block=function(el){
    var t=el.tagName;
    if(SKIP[t]||el.id===R||(el.id&&el.id.indexOf("__cc_")===0))return;
    var s=cs(el);if(gone(el,s))return;
    // The page's headline: a reader shows the title above the text and drops
    // a first <h1> as a repeat of it, so a headline that says more is an <h2>.
    if(t==="H1"){var ht=ownText(el);if(ht&&ht!==document.title.trim())push(inline(el,mk("h2")));return;}
    if(PASS[t]){push(inline(el,mk(t==="PRE"?"pre":t.toLowerCase())));return;}
    if(t==="HR"){push(mk("hr"));return;}
    if(t==="UL"||t==="OL"){
      var l=mk(t.toLowerCase());
      visKids(el).forEach(function(li){
        var item=mk("li");inline(li,item);
        if(/\S/.test(item.textContent))l.appendChild(item);
      });
      if(l.firstChild)push(l);return;
    }
    if(t==="DL"){var dl=mk("ul");var cur=null;
      visKids(el).forEach(function(c){
        if(c.tagName==="DT"){cur=mk("li");var b=mk("strong");inline(c,b);cur.appendChild(b);dl.appendChild(cur);}
        else if(c.tagName==="DD"){if(!cur){cur=mk("li");dl.appendChild(cur);}else cur.appendChild(document.createTextNode(": "));var sp=mk("span");inline(c,sp);while(sp.firstChild)cur.appendChild(sp.firstChild);}
      });if(dl.firstChild)push(dl);return;}
    if(t==="TABLE"){
      var rows=[];[].forEach.call(el.rows,function(r){if(gone(r,cs(r)))return;rows.push([].slice.call(r.cells));});
      if(!rows.length)return;
      var cols=Math.max.apply(null,rows.map(function(r){return r.length;}));
      var cap=el.caption?ownText(el.caption):"";
      var head=el.tHead&&el.tHead.rows.length?true:looksHead(rows[0]);
      if(cols<=2&&!head){var ul=mk("ul");rows.forEach(function(r){var li=mk("li");r.forEach(function(c,i){if(i)li.appendChild(document.createTextNode(": "));var sp=mk("span");inline(c,sp);while(sp.firstChild)li.appendChild(sp.firstChild);});ul.appendChild(li);});if(cap)push(mk("p",cap));push(ul);return;}
      push(table(rows,head,cap));return;
    }
    if(t==="FIGURE"){
      var cap2=el.querySelector("figcaption");var capText=cap2?ownText(cap2):"";
      var media=null,extra="";
      var sv=el.querySelector("svg");var im=el.querySelector("img");
      if(sv){media=svgCopy(sv);var w=svgWords(sv);extra=w.label;}
      else if(im){var src=url(im.currentSrc||im.src);if(src&&!/\.svg(\?|$)/i.test(src)){media=mk("img");media.src=src;media.alt=im.alt||"";}else extra=im.alt||"";}
      var rest=[];visKids(el).forEach(function(c){if(c!==cap2&&!c.contains(sv)&&!c.contains(im)&&c!==sv&&c!==im)rest.push(c);});
      if(media||capText||extra)push(figure(media,capText,extra));
      rest.forEach(block);return;
    }
    if(t==="IMG"){var src2=url(el.currentSrc||el.src);var b=el.getBoundingClientRect();if(b.width<48)return;
      if(src2&&!/\.svg(\?|$)/i.test(src2)){var im2=mk("img");im2.src=src2;im2.alt=el.alt||"";push(figure(im2,"",""));}
      else if(el.alt)push(mk("p",el.alt));return;}
    if(t==="svg"||t==="SVG"){var m=svgCopy(el);if(!m)return;var w2=svgWords(el);push(figure(m,w2.label,""));return;}
    if(t==="CANVAS"){var cl=el.getAttribute("aria-label");if(cl)push(mk("p",cl));return;}
    if(t==="DETAILS"){var sum=el.querySelector("summary");if(sum)push(inline(sum,mk(shut(el)?"p":"h3")));if(!shut(el))visKids(el).forEach(function(c){if(c!==sum)block(c);});return;}
    if(!hasBlockChild(el)){if(/\S/.test(el.textContent))push(para(el));return;}
    var rws=gridRows(el);
    if(rws){push(table(rws,looksHead(rws[0]),""));return;}
    if(rowLike(el)){push(inline(el,mk("p")));return;}
    // Mixed content: loose text between blocks becomes its own paragraph,
    // and a run of rows (a funnel, a bar list, a ledger) becomes a list.
    var run=null,rows=[];
    var flushRows=function(){
      if(rows.length>1){var ul=mk("ul");rows.forEach(function(r){ul.appendChild(inline(r,mk("li")));});push(ul);}
      else if(rows.length)push(inline(rows[0],mk("p")));
      rows=[];};
    for(var c=el.firstChild;c;c=c.nextSibling){
      var blk=false;
      if(c.nodeType===1&&!SKIP[c.tagName]){var cs2=cs(c);if(gone(c,cs2))continue;blk=solid(c,cs2)||(isBlock(cs2)&&!/\S/.test(c.textContent));}
      else if(c.nodeType!==3)continue;
      if(blk){if(run){push(tidy(run));run=null;}
        if(c.nodeType===1&&!PASS[c.tagName]&&!MEDIA[c.tagName]&&c.tagName!=="TABLE"&&rowLike(c)){rows.push(c);continue;}
        flushRows();block(c);}
      else if(c.nodeType===3&&!/\S/.test(c.nodeValue)){if(run)one(c,run,+s.fontWeight||400);}
      else{flushRows();if(!run)run=mk("p");one(c,run,+s.fontWeight||400);}
    }
    flushRows();
    if(run&&/\S/.test(run.textContent))push(tidy(run));
  };
  // The copy a read-later app keeps: built from the page as it is drawn
  // now, inside a <template> (never drawn, never in the page's own queries,
  // but in the HTML the app reads).
  var build=function(){
    out=mk("article");
    manyDetails=document.querySelectorAll("details").length>10;
    // The app takes the first <h1> as the document's title.
    var title=document.title.trim();if(title)out.appendChild(mk("h1",title));
    for(var c=document.body.firstElementChild;c;c=c.nextElementSibling)block(c);
    var tp=document.getElementById(R);
    if(!tp){tp=document.createElement("template");tp.id=R;document.body.appendChild(tp);}
    tp.content.replaceChildren(out);
    return /\S/.test(out.textContent.replace(title,""));
  };
  // Every other child of <body> is hidden from the app by an inline
  // visibility:hidden (the one signal it honours). On screen a !important
  // rule shows each one as the page itself would: MARK holds the page's own
  // inline visibility, SV the visibility the page gives it when that is not
  // "visible". The page's reads and writes of a marked element's visibility
  // go to MARK, so it never sees ours and its own are kept and restored.
  var P=CSSStyleDeclaration.prototype,SV="data-cc-sv",STYLE="__cc_rh_style";
  var vis=function(el,v){if(v)P.setProperty.call(el.style,"visibility",v);else P.removeProperty.call(el.style,"visibility");};
  var isVis=function(p){return String(p).toLowerCase()==="visibility";};
  var guard=function(el){
    var st=el.style,own=function(){return el.getAttribute(MARK)||"";},rec=function(v){el.setAttribute(MARK,v==null?"":String(v));fresh();};
    Object.defineProperty(st,"visibility",{configurable:true,get:own,set:rec});
    st.setProperty=function(p,v,pr){if(isVis(p))rec(v);else P.setProperty.call(st,p,v,pr);};
    st.removeProperty=function(p){if(!isVis(p))return P.removeProperty.call(st,p);var o=own();rec("");return o;};
    st.getPropertyValue=function(p){return isVis(p)?own():P.getPropertyValue.call(st,p);};
  };
  var unguard=function(el){var st=el.style;delete st.visibility;delete st.setProperty;delete st.removeProperty;delete st.getPropertyValue;};
  var hideOne=function(el){
    if(el.nodeType!==1||el.parentNode!==document.body||el.hasAttribute(MARK)||el.id===R||/^(SCRIPT|STYLE|TEMPLATE|LINK|META|NOSCRIPT|READWISE-.*)$/.test(el.tagName))return;
    el.setAttribute(MARK,P.getPropertyValue.call(el.style,"visibility"));
    vis(el,"hidden");guard(el);
  };
  var on=false,obs=null,timer=0,off=false,since=0;
  // Measured in bytes: Readwise parses a page past about 2 MB without
  // honouring the hidden marks (1.7 MB honoured, 3.2 MB not), and would keep
  // page and copy both.
  var big=function(){return new Blob([document.documentElement.outerHTML]).size>=16e5;};
  // What the page shows each marked element as, read with our inline value
  // and the attributes our rule matches taken away for a moment (no paint
  // happens in between).
  var fresh=function(){
    if(!on)return;
    var pend=obs?obs.takeRecords():[],els=[].slice.call(document.querySelectorAll("["+MARK+"]")),own=[],seen=[],i;
    for(i=0;i<els.length;i++){own.push(els[i].getAttribute(MARK));els[i].removeAttribute(MARK);els[i].removeAttribute(SV);vis(els[i],own[i]);}
    for(i=0;i<els.length;i++)seen.push(cs(els[i]).visibility);
    for(i=0;i<els.length;i++){els[i].setAttribute(MARK,own[i]);vis(els[i],"hidden");if(seen[i]!=="visible")els[i].setAttribute(SV,seen[i]);}
    if(obs)obs.takeRecords();
    if(pend.length)handle(pend);
  };
  var ours=function(n){var e=n.nodeType===1?n:n.parentElement;return !e||!!(e.closest&&e.closest('[id^="__cc_"],readwise-tooltip-container'));};
  var handle=function(recs){
    var page=false,re=false;
    recs.forEach(function(r){
      var t=r.target;
      if(r.type==="childList")[].forEach.call(r.addedNodes,function(n){if(n.parentNode===document.body){hideOne(n);re=true;}});
      else if(r.type==="attributes"){
        if(t.hasAttribute(MARK)){
          // The page replaced the whole style attribute: its visibility is the page's.
          if(r.attributeName==="style"){var v=P.getPropertyValue.call(t.style,"visibility");if(v!=="hidden"||P.getPropertyPriority.call(t.style,"visibility")){t.setAttribute(MARK,v);vis(t,"hidden");}}
          re=true;
        }else if(t===document.body)re=true;
      }
      if(!ours(t))page=true;
    });
    if(re)fresh();
    // The page changing under the extension (late data) rebuilds the copy
    // once it settles, for a while after the save starts. A live page would
    // otherwise rebuild it for as long as the person reads.
    if(page&&!timer&&Date.now()-since<1e4)timer=setTimeout(function(){timer=0;try{build();if(big()){off=true;stop();}}catch(e){}},1500);
  };
  var start=function(){
    if(on||off)return;on=true;since=Date.now();
    // A copy that failed or came out empty, or a page too big for the marks,
    // leaves the page as it is, so the app reads what it always did.
    var ok=false;try{ok=build();if(ok&&big())ok=!(off=true);}catch(e){}
    if(!ok){on=false;var tp=document.getElementById(R);if(tp)tp.remove();return;}
    if(!document.getElementById(STYLE)){var st=mk("style");st.id=STYLE;st.textContent="["+MARK+"]{visibility:visible!important}["+SV+"=hidden]{visibility:hidden!important}["+SV+"=collapse]{visibility:collapse!important}";document.head.appendChild(st);}
    for(var c=document.body.firstElementChild;c;c=c.nextElementSibling)hideOne(c);
    obs=new MutationObserver(handle);
    obs.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:["class","style","hidden"]});
    fresh();
  };
  var stop=function(){
    if(!on)return;on=false;if(obs)obs.disconnect();obs=null;clearTimeout(timer);timer=0;
    [].forEach.call(document.querySelectorAll("["+MARK+"]"),function(el){var o=el.getAttribute(MARK);unguard(el);el.removeAttribute(MARK);el.removeAttribute(SV);
      vis(el,o);if(el.getAttribute("style")==="")el.removeAttribute("style");});
    var st=document.getElementById(STYLE);if(st)st.remove();
    var tp=document.getElementById(R);if(tp)tp.remove();
  };
  var sync=function(){if(document.documentElement.classList.contains(ACTIVE)){start();fresh();}else stop();};
  new MutationObserver(sync).observe(document.documentElement,{attributes:true,attributeFilter:["class"]});
  sync();
})();</script>`;
