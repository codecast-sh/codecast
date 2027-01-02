// Markdown → the published reading page. Owns the marked configuration
// (heading anchors, server-side syntax highlighting, scrollable tables) and
// the ONE stylesheet every rendered-markdown surface wears: the stored artifact
// document (mdDocumentHtml) and the editor's live preview (artifactPages)
// both drop `.md` on their root and import MD_THEME_CSS, so the two can never
// drift apart.
//
// The document is stored as rendered HTML at publish time and served under a
// sandbox CSP with an opaque origin, so everything here is inline: no
// framework, no external script. Fonts come from the same Google Fonts source
// the injected bar already uses.

import { Marked, type TokenizerAndRendererExtension, type Tokens } from "marked";
import hljs from "highlight.js/lib/common";
import { escHtml, escAttr } from "./htmlEscape";
import { PAGE_WHEEL_JS, PAGE_WHEEL_MESSAGE } from "@codecast/shared/render";
import { PAGE_ADDRESS_JS, PAGE_HOSTED_JS } from "@codecast/shared/contracts";
import { PAGE_PICTURE_SOURCE } from "@codecast/shared/contracts/pagePictures";

// GitHub-style heading slugs: lowercase, strip punctuation, spaces to hyphens,
// numeric suffix on repeats. One `seen` map per render keeps ids unique
// within a document without leaking state between concurrent renders.
export function slugify(text: string, seen: Map<string, number>): string {
  const base =
    text
      .toLowerCase()
      .replace(/<[^>]+>/g, "")
      .replace(/&[a-z]+;|&#\d+;/g, "")
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/\s+/g, "-") || "section";
  const n = seen.get(base) ?? 0;
  seen.set(base, n + 1);
  return n === 0 ? base : `${base}-${n}`;
}

function highlight(code: string, lang: string | undefined): { html: string; lang: string | null } {
  const name = (lang ?? "").trim().split(/\s+/)[0];
  if (name && hljs.getLanguage(name)) {
    return { html: hljs.highlight(code, { language: name, ignoreIllegals: true }).value, lang: name };
  }
  return { html: escHtml(code), lang: name || null };
}

// A bare or <bracketed> web address is a link in markdown. The page's own copy
// of a picture stands where such an address was, so it is one too.
const PICTURE_LINK = new RegExp(`<(${PAGE_PICTURE_SOURCE})>|${PAGE_PICTURE_SOURCE}`);
const PICTURE_LINK_HERE = new RegExp(`^(?:${PICTURE_LINK.source})`);
const pictureLink: TokenizerAndRendererExtension = {
  name: "pictureLink",
  level: "inline",
  start: (src) => src.match(PICTURE_LINK)?.index,
  tokenizer(src) {
    const m = this.lexer.state.inLink ? null : src.match(PICTURE_LINK_HERE);
    return m ? { type: "pictureLink", raw: m[0], href: m[1] ?? m[0] } : undefined;
  },
  renderer: ({ href }) => `<a href="${href}">${href}</a>`,
};

function createMarked(): Marked {
  const seen = new Map<string, number>();
  return new Marked({
    gfm: true,
    extensions: [pictureLink],
    renderer: {
      heading({ tokens, depth }: Tokens.Heading) {
        const inner = this.parser.parseInline(tokens);
        const id = slugify(inner, seen);
        return `<h${depth} id="${escAttr(id)}">${inner}<a class="anchor" href="#${escAttr(id)}" aria-label="Link to this section">#</a></h${depth}>\n`;
      },
      code({ text, lang }: Tokens.Code) {
        const { html, lang: name } = highlight(text, lang);
        const cls = name ? ` class="language-${escAttr(name)}"` : "";
        const label = name ? ` data-lang="${escAttr(name)}"` : "";
        return `<pre${label}><code${cls}>${html}\n</code></pre>\n`;
      },
      table(token: Tokens.Table) {
        // A column holding sentences keeps a readable width; a narrow screen
        // scrolls the table rather than wrapping it one word to a line.
        const prose = token.header.map((_, i) => token.rows.some((r) => (r[i]?.text.length ?? 0) > PROSE_CELL_CHARS));
        const head = `<tr>${token.header.map((c, i) => cell.call(this, c, "th", prose[i])).join("")}</tr>`;
        const body = token.rows.map((r) => `<tr>${r.map((c, i) => cell.call(this, c, "td", prose[i])).join("")}</tr>`).join("");
        return `<div class="tbl"><table><thead>${head}</thead><tbody>${body}</tbody></table></div>\n`;
      },
    },
  });
}

const PROSE_CELL_CHARS = 32;

function cell(this: { parser: { parseInline(t: Tokens.Generic[]): string } }, c: Tokens.TableCell, tag: "th" | "td", prose = false): string {
  const align = c.align ? ` style="text-align:${c.align}"` : "";
  const cls = prose ? ` class="prose"` : "";
  return `<${tag}${cls}${align}>${this.parser.parseInline(c.tokens)}</${tag}>`;
}

/** Rendered body HTML (no document shell). */
export async function renderMarkdownBody(md: string): Promise<string> {
  return createMarked().parse(md, { async: true });
}


// The palette of codecast's Modern style: neutral surfaces, a near-black ink
// with a green cast, and the verdigris accent. The page (--md-page) is the
// app's background and the document sits on it as an outlined sheet (--md-bg).
// Syntax colours stay the web app's. Written once per scheme and emitted twice
// for dark, because dark applies either by choice (data-theme) or by the OS
// when the reader has made no choice.
const MD_LIGHT = `
  color-scheme: light;
  --md-page: #f4f5f3; --md-bg: #ffffff; --md-head: #111614; --md-ink: #2a322f; --md-mut: #5d6662; --md-dim: #8b9490;
  --md-line: rgba(17,22,20,.1); --md-card: #f6f7f5; --md-raise: #ffffff; --md-soft: rgba(17,22,20,.055);
  --md-accent: #1f7a6b; --md-link: #1a6c5e; --md-mark: rgba(234,179,8,.24); --md-quote: #c9cfcc;
  --md-shadow: 0 1px 2px rgba(16,24,22,.04), 0 18px 40px -24px rgba(16,24,22,.2);
  --md-check: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='white' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m4.2 8.3 2.5 2.5 5.1-5.4'/%3E%3C/svg%3E");
  --md-k: #859900; --md-s: #2aa198; --md-n: #d33682; --md-f: #268bd2; --md-c: #8b9490;
  --md-t: #b58900; --md-v: #cb4b16; --md-b: #dc322f;`;
const MD_DARK = `
  color-scheme: dark;
  --md-page: #101312; --md-bg: #171b1a; --md-head: #f1f3f2; --md-ink: #d2d8d5; --md-mut: #9aa39f; --md-dim: #6c7571;
  --md-line: rgba(255,255,255,.085); --md-card: #1d2220; --md-raise: #212725; --md-soft: rgba(255,255,255,.07);
  --md-accent: #5dbfa9; --md-link: #72c9b5; --md-mark: rgba(234,179,8,.26); --md-quote: #3a423f;
  --md-shadow: 0 1px 2px rgba(0,0,0,.4), 0 20px 48px -24px rgba(0,0,0,.7); --md-c: #6c7571;
  --md-check: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23101312' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m4.2 8.3 2.5 2.5 5.1-5.4'/%3E%3C/svg%3E");`;

const MONO = `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
const SANS = `"Instrument Sans", system-ui, -apple-system, "Segoe UI", sans-serif`;

/** Loaded by BOTH the published document and the editor preview. Instrument
 * Sans (the Modern interface face) for text and headings, JetBrains Mono for
 * code only. The @import has to be the first rule of whichever <style> holds
 * this. */
export const MD_THEME_CSS = `
@import url("https://fonts.googleapis.com/css2?family=Instrument+Sans:ital,wght@0,400..700;1,400..700&family=JetBrains+Mono:wght@400;500;600&display=swap");
:root {${MD_LIGHT} }
@media (prefers-color-scheme: dark) { :root:not([data-theme=light]) {${MD_DARK} } }
:root[data-theme=dark] {${MD_DARK} }
.md {
  font: 400 clamp(16px, .97rem + .1vw, 16.5px)/1.68 ${SANS};
  color: var(--md-ink);
  -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility;
  font-feature-settings: "kern", "liga", "calt";
  overflow-wrap: break-word; hanging-punctuation: first;
}
.md > :first-child { margin-top: 0; }
.md > :last-child { margin-bottom: 0; }
.md ::selection { background: color-mix(in srgb, var(--md-accent) 24%, transparent); }
.md p { margin: 0 0 1.1em; text-wrap: pretty; }
.md h1, .md h2, .md h3, .md h4, .md h5, .md h6 {
  position: relative; font-family: ${SANS}; font-weight: 600; line-height: 1.3; color: var(--md-head);
  letter-spacing: -.012em; text-wrap: balance; scroll-margin-top: 64px;
}
.md h1 { font-size: 2.05em; margin: 0 0 .8em; letter-spacing: -.028em; line-height: 1.14; }
/* The page title closes on a hairline across the sheet, like a document head. */
.md > h1:first-child { padding-bottom: .7em; margin-bottom: 1.1em; border-bottom: 1px solid var(--md-line); }
.md h2 { font-size: 1.36em; margin: 2em 0 .55em; letter-spacing: -.018em; }
.md h3 { font-size: 1.1em; margin: 1.7em 0 .45em; }
.md h4 { font-size: 1em; margin: 1.5em 0 .4em; }
.md h5, .md h6 { font-size: .88em; color: var(--md-mut); margin: 1.5em 0 .4em; letter-spacing: 0; }
.md .anchor { position: absolute; right: 100%; margin-right: .5em; top: 0; color: var(--md-dim);
  font-weight: 500; text-decoration: none; opacity: 0; transition: opacity .15s ease, color .15s ease; }
.md .anchor:hover { color: var(--md-accent); }
.md h1 .anchor { line-height: 1.14; }
.md :is(h1,h2,h3,h4,h5,h6):hover .anchor, .md .anchor:focus-visible { opacity: 1; }
.md a { color: var(--md-link); text-decoration: underline; text-decoration-thickness: 1px;
  text-decoration-color: color-mix(in srgb, var(--md-link) 35%, transparent); text-underline-offset: .2em;
  transition: text-decoration-color .15s ease, color .15s ease; }
.md a:hover { text-decoration-color: currentColor; }
.md strong { font-weight: 600; color: var(--md-head); }
.md em { font-style: italic; }
.md mark { background: var(--md-mark); color: inherit; padding: 0 .15em; border-radius: 3px; }
.md del { color: var(--md-mut); }
.md small { font-size: .85em; color: var(--md-mut); }
.md sup, .md sub { font-size: .7em; line-height: 0; }
.md code, .md kbd, .md samp { font-family: ${MONO}; font-size: .84em; font-variant-ligatures: none; }
.md :not(pre) > code { background: var(--md-soft); padding: .12em .36em; border-radius: 5px; color: var(--md-head); }
.md a > code { color: inherit; }
.md kbd { display: inline-block; font-size: .74em; line-height: 1; padding: .32em .5em .26em; border: 1px solid var(--md-line);
  border-bottom-width: 2px; border-radius: 5px; background: var(--md-raise); color: var(--md-mut); vertical-align: .1em; }
.md pre { position: relative; margin: 1.5em 0; padding: 1.05em 1.2em; background: var(--md-card);
  border: 1px solid var(--md-line); border-radius: 10px; overflow-x: auto; font-size: .8em; line-height: 1.65;
  -webkit-overflow-scrolling: touch; tab-size: 2; }
/* Long lines wrap by default; the Wrap toggle (.nowrap) puts them back on one scrolling line. */
.md pre code { display: block; font-size: 1em; background: none; padding: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--md-ink); }
.md pre.nowrap code { white-space: pre; overflow-wrap: normal; }
.md pre[data-lang], .md pre:has(> .tools) { padding-top: 2.3em; }
.md pre[data-lang]::before { content: attr(data-lang); position: absolute; top: 10px; left: 1.5em; color: var(--md-dim);
  font: 500 .8em/1 ${MONO}; pointer-events: none; }
.md pre .tools { position: absolute; top: 6px; right: 8px; display: flex; gap: 4px; opacity: 0; transition: opacity .15s ease; }
.md pre .tools button { all: unset; cursor: pointer; color: var(--md-mut);
  font: 500 .8em/1 ${SANS}; padding: 5px 8px; border-radius: 6px;
  background: var(--md-raise); border: 1px solid var(--md-line); transition: color .15s ease; }
.md pre:hover .tools, .md pre .tools:focus-within, .md pre .tools:has(.done) { opacity: 1; }
.md pre .tools button:hover { color: var(--md-head); }
.md pre .tools button:focus-visible { box-shadow: 0 0 0 2px var(--md-accent); }
.md pre .tools .wrap[aria-pressed=true], .md pre .copy.done { color: var(--md-accent); border-color: color-mix(in srgb, var(--md-accent) 45%, transparent); }
@media (hover: none) { .md pre .tools { opacity: 1; } }
.md blockquote { margin: 1.4em 0; padding: .1em 0 .1em 1.1em; border-left: 2px solid var(--md-quote); color: var(--md-mut); }
.md blockquote p { margin-bottom: .7em; }
.md blockquote > :last-child { margin-bottom: 0; }
.md ul, .md ol { margin: 0 0 1.1em; padding-left: 1.4em; }
.md li { margin: .35em 0; padding-left: .3em; }
.md li > p { margin-bottom: .5em; }
.md li > ul, .md li > ol { margin: .3em 0 .3em; }
.md li::marker { color: var(--md-accent); }
.md li li::marker { color: var(--md-dim); }
.md ol > li::marker { font-weight: 600; font-variant-numeric: tabular-nums; }
.md li:has(> input[type=checkbox]) { list-style: none; margin-left: -1.4em; padding-left: 0; display: flex; gap: .6em; align-items: flex-start; }
/* The box sits centred on the first line; the tick is an icon, centred in it. */
.md input[type=checkbox] { appearance: none; -webkit-appearance: none; width: 1.05em; height: 1.05em; margin: calc((1.68em - 1.05em) / 2 + .06em) 0 0; flex: none;
  border: 1.5px solid var(--md-dim); border-radius: .3em; background: var(--md-raise) center / 100% 100% no-repeat; opacity: 1; }
.md input[type=checkbox]:checked { border-color: var(--md-accent); background-color: var(--md-accent); background-image: var(--md-check); }
.md li:has(> input[type=checkbox]:checked) { color: var(--md-dim); text-decoration: line-through;
  text-decoration-color: color-mix(in srgb, var(--md-dim) 60%, transparent); }
.md hr { border: 0; border-top: 1px solid var(--md-line); margin: 2.4em 0; height: 0; }
.md img, .md video { display: block; max-width: 100%; height: auto; margin: 1.5em auto; border-radius: 8px;
  box-shadow: 0 0 0 1px var(--md-line); }
.md p > img:only-child { margin: .2em auto; }
.md figure { margin: 1.5em 0; }
.md figcaption { text-align: center; color: var(--md-mut); font-size: .84em; line-height: 1.5; margin-top: .7em; }
.md .tbl { margin: 1.5em 0; overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid var(--md-line); border-radius: 10px;
  /* Scroll shadows: an edge with columns hidden past it darkens; the local
     layers cover each shadow once that edge is scrolled to. */
  background:
    linear-gradient(to right, var(--md-bg) 40%, transparent) left / 28px 100% no-repeat local,
    linear-gradient(to left, var(--md-bg) 40%, transparent) right / 28px 100% no-repeat local,
    radial-gradient(farthest-side at 0 50%, color-mix(in srgb, var(--md-ink) 22%, transparent), transparent) left / 12px 100% no-repeat scroll,
    radial-gradient(farthest-side at 100% 50%, color-mix(in srgb, var(--md-ink) 22%, transparent), transparent) right / 12px 100% no-repeat scroll,
    var(--md-bg); }
/* A scrollbar that stays visible where the platform would hide it until scrolled. */
.md .tbl::-webkit-scrollbar { height: 8px; }
.md .tbl::-webkit-scrollbar-track { background: transparent; }
.md .tbl::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--md-mut) 45%, transparent); border-radius: 4px; border: 2px solid transparent; background-clip: padding-box; }
.md table { border-collapse: collapse; width: 100%; font-size: .92em; line-height: 1.5; font-variant-numeric: tabular-nums lining-nums; }
.md th, .md td { text-align: left; padding: .6em .9em; border-bottom: 1px solid var(--md-line); vertical-align: top; }
.md td.prose { min-width: 15em; }
.md th { font-weight: 600; font-size: .9em; color: var(--md-head); background: color-mix(in srgb, var(--md-accent) 7%, var(--md-bg)); white-space: nowrap; }
.md tbody tr:last-child td { border-bottom: 0; }
.md tbody tr:hover td { background: color-mix(in srgb, var(--md-card) 60%, transparent); }
.md details { margin: 1.2em 0; padding: .65em 1em; border: 1px solid var(--md-line); border-radius: 10px; background: var(--md-card); }
.md summary { cursor: pointer; font-weight: 600; color: var(--md-head); }
.md summary::marker { color: var(--md-accent); }
.md details[open] > summary { margin-bottom: .6em; }
.md .hljs-comment, .md .hljs-quote { color: var(--md-c); font-style: italic; }
.md .hljs-keyword, .md .hljs-selector-tag, .md .hljs-doctag, .md .hljs-formula { color: var(--md-k); }
.md .hljs-string, .md .hljs-regexp, .md .hljs-addition, .md .hljs-meta .hljs-string { color: var(--md-s); }
.md .hljs-number, .md .hljs-literal, .md .hljs-symbol, .md .hljs-bullet, .md .hljs-link { color: var(--md-n); }
.md .hljs-title, .md .hljs-title.function_, .md .hljs-section, .md .hljs-name, .md .hljs-selector-id, .md .hljs-selector-class { color: var(--md-f); }
.md .hljs-type, .md .hljs-title.class_, .md .hljs-class .hljs-title, .md .hljs-attr, .md .hljs-attribute { color: var(--md-t); }
.md .hljs-variable, .md .hljs-template-variable, .md .hljs-selector-attr, .md .hljs-selector-pseudo, .md .hljs-meta, .md .hljs-params { color: var(--md-v); }
.md .hljs-built_in { color: var(--md-b); }
.md .hljs-deletion { color: var(--md-b); }
.md .hljs-emphasis { font-style: italic; }
.md .hljs-strong { font-weight: 600; }
.md .hljs-tag { color: var(--md-mut); }
.md .hljs-tag .hljs-name { color: var(--md-f); }
`;

// Theme choice. The embedding codecast window wins (it passes ?theme= for the
// first paint and posts "codecast:theme" when its setting changes), then the
// reader's own toggle, then the OS. Runs in <head> so the first paint already
// wears the right palette. The artifact origin is opaque, so storage throws:
// the reader's choice also rides the address (?theme=) to survive a reload.
const MD_THEME_BOOT = `<script>(function(){
  var d=document.documentElement,t=null,framed=${PAGE_HOSTED_JS},here=${PAGE_ADDRESS_JS};
  try{t=new URLSearchParams(here.search).get("theme");}catch(e){}
  if(t!=="dark"&&t!=="light"){try{t=localStorage.getItem("cc-md-theme");}catch(e){t=null;}}
  if(t==="dark"||t==="light"){d.setAttribute("data-theme",t);if(framed)d.setAttribute("data-theme-host","");}
  if(framed&&/[?&]embed=1(&|$)/.test(here.search))d.setAttribute("data-embed","");
})();</script>`;

const SUN = `<svg class="sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`;
const MOON = `<svg class="moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"/></svg>`;

/** Progressive enhancement: a copy button on every code block, and the light
 * and dark toggle. The stored HTML stays semantic; a reader with scripts off
 * gets the code and the OS colour scheme. */
const MD_SCRIPT = `<script>(function(){
  var pres=document.querySelectorAll(".md pre");
  Array.prototype.forEach.call(pres,function(pre){
    var code=pre.querySelector("code"); if(!code) return;
    var tools=document.createElement("div"); tools.className="tools";
    var w=document.createElement("button"); w.type="button"; w.className="wrap"; w.textContent="Wrap";
    w.setAttribute("aria-pressed","true"); w.setAttribute("aria-label","Wrap long lines");
    w.addEventListener("click",function(){
      var on=pre.classList.toggle("nowrap"); w.setAttribute("aria-pressed",on?"false":"true"); });
    var b=document.createElement("button"); b.type="button"; b.className="copy"; b.textContent="Copy";
    b.setAttribute("aria-label","Copy code");
    var t=null;
    b.addEventListener("click",function(){
      var text=code.textContent.replace(/\\n$/,"");
      var done=function(){ b.textContent="Copied"; b.classList.add("done");
        if(t) clearTimeout(t); t=setTimeout(function(){ b.textContent="Copy"; b.classList.remove("done"); },1400); };
      var fallback=function(){
        var ta=document.createElement("textarea"); ta.value=text; ta.setAttribute("readonly","");
        ta.style.position="fixed"; ta.style.opacity="0"; document.body.appendChild(ta); ta.select();
        try{ document.execCommand("copy"); done(); }catch(e){} document.body.removeChild(ta); };
      if(navigator.clipboard&&navigator.clipboard.writeText){ navigator.clipboard.writeText(text).then(done,fallback); }
      else fallback();
    });
    tools.appendChild(w); tools.appendChild(b); pre.appendChild(tools);
  });

  var d=document.documentElement;
  var os=window.matchMedia?matchMedia("(prefers-color-scheme: dark)"):null;
  var still=window.matchMedia&&matchMedia("(prefers-reduced-motion: reduce)").matches;
  var current=function(){var t=d.getAttribute("data-theme");return t||(os&&os.matches?"dark":"light");};
  var toggle=document.querySelector(".md-theme");
  var label=function(){if(toggle)toggle.setAttribute("aria-label",current()==="dark"?"Switch to light":"Switch to dark");};
  // Apply a theme. From a click the new palette grows out of the button as a
  // circle; a change from the host just crossfades.
  var setTheme=function(t,from){
    if(t===current()&&d.hasAttribute("data-theme")) return;
    var apply=function(){d.setAttribute("data-theme",t);label();};
    if(still||!document.startViewTransition){apply();return;}
    var vt=document.startViewTransition(apply);
    if(!from) return;
    var x=from.clientX,y=from.clientY,r=Math.hypot(Math.max(x,innerWidth-x),Math.max(y,innerHeight-y));
    vt.ready.then(function(){
      d.animate({clipPath:["circle(0px at "+x+"px "+y+"px)","circle("+r+"px at "+x+"px "+y+"px)"]},
        {duration:560,easing:"cubic-bezier(.3,.7,.2,1)",pseudoElement:"::view-transition-new(root)"});
    });
  };
  label();
  if(toggle) toggle.addEventListener("click",function(e){
    var t=current()==="dark"?"light":"dark";
    var r=toggle.getBoundingClientRect();
    setTheme(t,{clientX:e.clientX||r.left+r.width/2,clientY:e.clientY||r.top+r.height/2});
    try{localStorage.setItem("cc-md-theme",t);}catch(err){}
    try{var u=new URL(location.href);u.searchParams.set("theme",t);history.replaceState(history.state,"",u.href);}catch(err){}
  });
  if(os&&os.addEventListener) os.addEventListener("change",label);
  ${PAGE_WHEEL_JS}
  // The host's live palette (its --sol-* tokens, whatever colour theme and
  // visual style it wears) repaints the page in it, so an embedded page reads
  // as part of the window around it. Opened on its own, the page keeps its own.
  var hostCss=null;
  var palette=function(t){
    var v=function(k){var x=t[k];return typeof x==="string"&&/^[^;{}<>]+$/.test(x)?x:null;};
    var bg=v("sol-bg"),tx=v("sol-text");
    if(!bg||!tx) return;
    var map={"md-page":bg,"md-bg":bg,"md-head":tx,"md-ink":v("sol-text-secondary")||tx,"md-mut":v("sol-text-muted"),"md-dim":v("sol-text-dim"),
      "md-card":v("sol-bg-alt"),"md-raise":v("sol-card"),"md-accent":v("sol-cyan"),"md-link":v("sol-cyan"),
      "md-k":v("sol-green"),"md-s":v("sol-cyan"),"md-n":v("sol-magenta"),"md-f":v("sol-blue"),"md-c":v("sol-text-dim"),
      "md-t":v("sol-yellow"),"md-v":v("sol-orange"),"md-b":v("sol-red")};
    var css=":root:root:root{";
    for(var k in map) if(map[k]) css+="--"+k+":"+map[k]+";";
    css+="--md-line:color-mix(in srgb,"+(v("sol-border")||tx)+" 45%,transparent);--md-soft:color-mix(in srgb,"+tx+" 6%,transparent);}";
    if(!hostCss){hostCss=document.createElement("style");document.head.appendChild(hostCss);}
    hostCss.textContent=css;
  };
  window.addEventListener("message",function(e){
    var m=e.data;
    if(e.source===window.parent&&m&&m.type===${JSON.stringify(PAGE_WHEEL_MESSAGE)}){ccWheel(m);return;}
    if(e.source!==window.parent||!m||m.type!=="codecast:theme"||(m.theme!=="dark"&&m.theme!=="light")) return;
    d.setAttribute("data-theme-host","");
    if(m.tokens&&typeof m.tokens==="object") palette(m.tokens);
    setTheme(m.theme,null);
  });
})();</script>`;

// The stored document wraps the rendered body in exactly this pair, which is
// what lets restyleMarkdownDocument lift the body back out of a stored page.
const MAIN_OPEN = `<main class="md">\n`;
const MAIN_CLOSE = `\n</main>`;

/** The stored artifact document for a markdown publish. It goes through
 * brandArtifactHtml at serve time like any HTML: the bar reserves its own
 * 40px at the top of <html> and follows the page's background as it changes,
 * so the theme never has to talk to the bar. */
export function mdDocumentHtml(o: { title: string; bodyHtml: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${escHtml(o.title)}</title>
${MD_THEME_BOOT}
<style>${MD_THEME_CSS}
  * { box-sizing: border-box; }
  html { background: var(--md-page); }
  body { margin: 0; background: var(--md-page); color: var(--md-ink); min-height: 100vh;
    padding: clamp(16px, 5vh, 48px) calc(20px + env(safe-area-inset-right)) calc(96px + env(safe-area-inset-bottom)) calc(20px + env(safe-area-inset-left)); }
  /* The document is a sheet on the page: one hairline, a soft lift, the
     card radius of the app's Modern style. */
  main { max-width: 56rem; margin: 0 auto; background: var(--md-bg);
    border: 1px solid var(--md-line); border-radius: 14px; box-shadow: var(--md-shadow);
    padding: clamp(36px, 6vw, 64px) clamp(28px, 7vw, 76px) clamp(40px, 6vw, 72px);
    animation: md-rise .6s cubic-bezier(.2,.7,.2,1) both; }
  /* A table wider than the text column spreads past it, centred, up to the viewport. */
  main.md .tbl { width: max-content; min-width: 100%; max-width: min(calc(100vw - 64px), 72rem);
    margin-left: 50%; transform: translateX(-50%); }
  @keyframes md-rise { from { opacity: 0; transform: translateY(8px); } }
  ::view-transition-old(root), ::view-transition-new(root) { animation: none; mix-blend-mode: normal; }
  .md-theme { all: unset; position: fixed; right: calc(18px + env(safe-area-inset-right)); bottom: calc(18px + env(safe-area-inset-bottom));
    z-index: 10; width: 38px; height: 38px; border-radius: 999px; cursor: pointer; display: grid; place-items: center;
    color: var(--md-mut); background: color-mix(in srgb, var(--md-raise) 88%, transparent);
    box-shadow: 0 0 0 1px var(--md-line), 0 6px 20px -8px rgba(16,24,22,.3);
    -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px);
    transition: color .2s ease, transform .2s cubic-bezier(.3,.7,.2,1); -webkit-tap-highlight-color: transparent; }
  .md-theme:hover { color: var(--md-head); transform: translateY(-2px); }
  .md-theme:active { transform: scale(.94); }
  .md-theme:focus-visible { box-shadow: 0 0 0 2px var(--md-accent); }
  .md-theme svg { grid-area: 1 / 1; width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.8;
    stroke-linecap: round; stroke-linejoin: round; transition: transform .5s cubic-bezier(.3,.7,.2,1), opacity .3s ease; }
  .md-theme .sun { opacity: 0; transform: rotate(-90deg) scale(.5); }
  :root[data-theme=dark] .md-theme .sun { opacity: 1; transform: none; color: #b58900; }
  :root[data-theme=dark] .md-theme .moon { opacity: 0; transform: rotate(90deg) scale(.5); }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme]) .md-theme .sun { opacity: 1; transform: none; color: #b58900; }
    :root:not([data-theme]) .md-theme .moon { opacity: 0; transform: rotate(90deg) scale(.5); }
  }
  /* Framed by a codecast embed, the frame is the sheet: the document fills it
     as one surface, with no page around it and no outline of its own. */
  :root[data-embed], :root[data-embed] body { background: var(--md-bg); }
  :root[data-embed] body { min-height: 0; padding: 0; }
  :root[data-embed] main { max-width: 54rem; border: 0; border-radius: 0; box-shadow: none; animation: none;
    padding: clamp(28px, 5.5vw, 56px) clamp(24px, 6vw, 56px) clamp(36px, 6vw, 64px); }
  /* A codecast window framing the page owns its theme. */
  :root[data-theme-host] .md-theme { display: none; }
  @media (prefers-reduced-motion: reduce) { main { animation: none; } .md-theme svg { transition: none; } }
  @media (max-width: 640px) {
    html, body { background: var(--md-bg); }
    body { padding: 0 0 calc(96px + env(safe-area-inset-bottom)); }
    main { border: 0; border-radius: 0; box-shadow: none;
      padding: 28px calc(22px + env(safe-area-inset-right)) 0 calc(22px + env(safe-area-inset-left)); }
    .md .anchor { display: none; } .md h1 { font-size: 1.75em; }
  }
  @media print {
    :root { --md-page: #fff; --md-bg: #fff; --md-ink: #000; --md-head: #000; --md-card: #fff; }
    body { padding: 0; }
    main { max-width: none; padding: 0; border: 0; box-shadow: none; animation: none; }
    .md .anchor, .md pre .tools, .md-theme { display: none !important; }
    .md pre, .md blockquote, .md .tbl, .md img { break-inside: avoid; }
    main.md .tbl { width: auto; max-width: none; margin-left: 0; transform: none; }
    .md a { color: inherit; text-decoration: none; }
  }
</style>
</head>
<body>
${MAIN_OPEN}${o.bodyHtml}${MAIN_CLOSE}
<button class="md-theme" type="button" title="Light or dark">${SUN}${MOON}</button>
${MD_SCRIPT}
</body>
</html>`;
}

/** Full render: markdown source → stored document. */
export async function renderMarkdownDocument(md: string, title: string): Promise<string> {
  return mdDocumentHtml({ title, bodyHtml: await renderMarkdownBody(md) });
}

/** A stored markdown page wearing the CURRENT shell. The stored document froze
 * the theme of the day it was published; serving re-wraps its rendered body so
 * every page, old or new, reads the same. A document not in the stored shape
 * is returned as it is. */
export function restyleMarkdownDocument(stored: string, title: string): string {
  const start = stored.indexOf(MAIN_OPEN);
  const end = stored.lastIndexOf(MAIN_CLOSE);
  if (start < 0 || end < start + MAIN_OPEN.length) return stored;
  return mdDocumentHtml({ title, bodyHtml: stored.slice(start + MAIN_OPEN.length, end) });
}
