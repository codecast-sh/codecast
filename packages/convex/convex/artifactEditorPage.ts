// The browser editor of a published page (?edit=1): the source beside a live
// preview. A pure string builder, like the pages in artifactPages.ts.
import { escHtml } from "./htmlEscape";
import { MD_THEME_CSS } from "./artifactMarkdown";
import { pageShell, topRow } from "./artifactPageShell";
import { PAGE_PICTURE_SOURCE } from "@codecast/shared/contracts/pagePictures";

export function editorPage(o: {
  slug: string;
  title: string;
  kind: string;
  source: string;
  version: number;
  apiBase: string;
  shareUrl: string;
  /** Where the page's own pictures answer, and the gate keys they need (contracts/pagePictures). */
  pictureBase: string;
  gateQuery: string;
}): string {
  const isMd = o.kind === "markdown";
  const previewEl = isMd
    ? `<style>${MD_THEME_CSS}</style><div id="pv" class="md" aria-label="Preview"></div>`
    : `<iframe id="pv" sandbox="allow-scripts" title="Preview"></iframe>`;
  const extra = `
  .edcard { padding: 0; display: flex; flex-direction: column; height: calc(100vh - 130px); min-height: 420px; overflow: hidden; }
  .edbar { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid rgba(0,0,0,.07); flex-wrap: wrap; }
  .edbar .st { opacity: .6; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dirty { color: var(--coral); font-weight: 600; white-space: nowrap; }
  .split { display: flex; flex: 1; min-height: 0; }
  #ed { flex: 1; min-width: 0; border: 0; outline: none; resize: none; padding: 14px;
    font: 12.5px/1.55 ui-monospace, "SF Mono", Menlo, monospace; color: var(--ink); background: var(--card); }
  #pv { flex: 1; min-width: 0; border: 0; border-left: 1px solid rgba(0,0,0,.08); background: var(--bg); }
  div#pv.md { overflow-y: auto; padding: 24px 28px; background: var(--md-bg); font-size: 15px; }
  #nm { width: 140px; padding: 6px 9px; font-size: 12px; }
  #tgl { display: none; }
  @media (max-width: 900px) {
    #tgl { display: inline-block; }
    .split.showpv #ed { display: none; }
    .split:not(.showpv) #pv { display: none; }
    #pv { border-left: 0; }
    .edcard { height: calc(100vh - 150px); }
    #nm { width: 110px; }
  }`;
  const body = `
${topRow(`${o.title} — edit`, o.shareUrl, "← Back")}
<div class="card edcard">
  <div class="edbar">
    <span class="st">v${o.version} (${escHtml(o.kind)}) · publish mints a new version · Cmd/Ctrl+S</span>
    <span id="dirty" class="dirty" hidden>● unsaved</span>
    <span style="flex:1"></span>
    <button class="ghost" id="tgl" type="button">Preview</button>
    <input type="text" id="nm" placeholder="Your name" autocomplete="name">
    <button class="primary" id="save" type="button" style="padding:6px 14px;font-size:12px">Publish</button>
  </div>
  <div class="err" id="err" style="padding:0 14px" role="alert"></div>
  <div class="split" id="split">
    <textarea id="ed" spellcheck="false" autocapitalize="off">${escHtml(o.source)}</textarea>
    ${previewEl}
  </div>
</div>
<script>(function(){
  var IS_MD=${JSON.stringify(isMd)};
  var frag=new URLSearchParams(location.hash.replace(/^#/,""));
  var key=frag.get("o")||frag.get("ed")||"";
  var ed=document.getElementById("ed"),err=document.getElementById("err");
  var save=document.getElementById("save"),nm=document.getElementById("nm");
  var pv=document.getElementById("pv"),tgl=document.getElementById("tgl"),split=document.getElementById("split");
  var dirtyEl=document.getElementById("dirty");
  var initial=ed.value;
  var mem={};
  var sGet=function(k){try{var v=localStorage.getItem(k);if(v!=null)return v;}catch(e){}return mem[k]||"";};
  var sSet=function(k,v){mem[k]=v;try{localStorage.setItem(k,v);}catch(e){}};
  nm.value=sGet("__cc_name");
  nm.addEventListener("input",function(){sSet("__cc_name",nm.value);});
  var dirty=function(){return ed.value!==initial;};
  var syncDirty=function(){dirtyEl.hidden=!dirty();};
  window.addEventListener("beforeunload",function(e){if(dirty()){e.preventDefault();e.returnValue="";}});
  // Minimal markdown approximation for LIVE PREVIEW ONLY — the server render
  // (marked) is authoritative and happens on publish.
  var mdr=function(src){
    var esc=function(s){return s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");};
    var inline=function(s){
      s=esc(s);
      s=s.replace(/\`([^\`]+)\`/g,"<code>$1</code>");
      s=s.replace(/\\*\\*([^*]+)\\*\\*/g,"<strong>$1</strong>");
      s=s.replace(/(^|[^*])\\*([^*]+)\\*/g,"$1<em>$2</em>");
      // Only web, mail and relative links: this document holds the #o/#ed
      // key, and a javascript: link in an editor's source would run here.
      s=s.replace(/!?\\[([^\\]]*)\\]\\(([^)]+)\\)/g,function(m,t,u){
        var bare=u.replace(/[\\x00-\\x20]/g,"");
        return /^[a-z][a-z0-9+.-]*:/i.test(bare)&&!/^(https?|mailto):/i.test(bare)?t:'<a href="'+u+'">'+t+'</a>';});
      return s;
    };
    var lines=src.split(/\\r?\\n/);
    var out=[],i,inCode=false,codeBuf=[],listMode="";
    var closeList=function(){if(listMode){out.push(listMode==="ul"?"</ul>":"</ol>");listMode="";}};
    for(i=0;i<lines.length;i++){
      var L=lines[i];
      if(/^\\s*\`\`\`/.test(L)){
        if(inCode){out.push("<pre><code>"+esc(codeBuf.join("\\n"))+"</code></pre>");codeBuf=[];inCode=false;}
        else{closeList();inCode=true;}
        continue;
      }
      if(inCode){codeBuf.push(L);continue;}
      var h=L.match(/^(#{1,6})\\s+(.*)$/);
      if(h){closeList();out.push("<h"+h[1].length+">"+inline(h[2])+"</h"+h[1].length+">");continue;}
      if(/^\\s*(---+|\\*\\*\\*+|___+)\\s*$/.test(L)){closeList();out.push("<hr>");continue;}
      var q=L.match(/^>\\s?(.*)$/);
      if(q){closeList();out.push("<blockquote>"+inline(q[1])+"</blockquote>");continue;}
      var ul=L.match(/^\\s*[-*+]\\s+(.*)$/);
      if(ul){if(listMode!=="ul"){closeList();out.push("<ul>");listMode="ul";}out.push("<li>"+inline(ul[1])+"</li>");continue;}
      var ol=L.match(/^\\s*\\d+[.)]\\s+(.*)$/);
      if(ol){if(listMode!=="ol"){closeList();out.push("<ol>");listMode="ol";}out.push("<li>"+inline(ol[1])+"</li>");continue;}
      if(!L.trim()){closeList();continue;}
      closeList();out.push("<p>"+inline(L)+"</p>");
    }
    if(inCode)out.push("<pre><code>"+esc(codeBuf.join("\\n"))+"</code></pre>");
    closeList();
    return out.join("\\n");
  };
  var picRe=new RegExp(${JSON.stringify(PAGE_PICTURE_SOURCE)},"g"),picBase=${JSON.stringify(o.pictureBase)},picQuery=${JSON.stringify(o.gateQuery ? `?${o.gateQuery}` : "")};
  var render=function(){
    var address=function(p){return picBase+p+picQuery;};
    // mdr escapes every quote in words, so a quoted part is an address in a link.
    if(IS_MD){pv.innerHTML=mdr(ed.value).replace(/"[^"]*"/g,function(q){return q.replace(picRe,address);});}
    else{pv.srcdoc=ed.value.replace(picRe,address);}
  };
  var rt=null;
  ed.addEventListener("input",function(){
    syncDirty();
    if(rt)clearTimeout(rt);
    rt=setTimeout(render,IS_MD?150:400);
  });
  render();
  if(tgl)tgl.addEventListener("click",function(){
    var showing=split.classList.toggle("showpv");
    tgl.textContent=showing?"Edit":"Preview";
    if(showing)render();
  });
  var doSave=function(){
    err.textContent="";
    if(!key){err.textContent="No edit key in the URL — ask the author for an edit link";return;}
    if(save.disabled)return;
    save.textContent="Publishing…";save.disabled=true;
    fetch(${JSON.stringify(o.apiBase)}+"/cli/artifacts/edit",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({slug:${JSON.stringify(o.slug)},key:key,content:ed.value,editor_name:nm.value||undefined})})
      .then(function(r){return r.json();})
      .then(function(j){
        save.disabled=false;save.textContent="Publish";
        if(j&&j.version){
          initial=ed.value;syncDirty();
          var u=new URL(location.href);u.searchParams.delete("edit");u.searchParams.set("r",j.version);
          location.href=u.pathname+u.search+location.hash;
        }
        else err.textContent=(j&&j.error)||"Publish failed";
      },function(){save.disabled=false;save.textContent="Publish";err.textContent="Network error";});
  };
  save.addEventListener("click",doSave);
  document.addEventListener("keydown",function(e){
    if((e.metaKey||e.ctrlKey)&&(e.key==="s"||e.key==="S")){e.preventDefault();doSave();}
  });
})();</script>`;
  return pageShell(`${o.title} — edit`, body, extra);
}
