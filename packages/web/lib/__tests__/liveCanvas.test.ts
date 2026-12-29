import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { buildCanvasRuntime } from "../../scripts/build-canvas-runtime.mjs";
import { buildLiveCanvas } from "../../../shared/render/liveCanvas";
import { canvasHrefToRoute } from "../canvasLinks";
import { isLiveCanvas as decide } from "../../../shared/render/isLiveCanvas";
import { defuseShadowTemplates, writeDefused } from "../../../shared/render/shadowTemplates";
import { closedPicturesDrawn } from "../canvasClosedPictures";

const isLiveCanvas = (code: string) => decide(code, closedPicturesDrawn);
const build = (code: string) => buildLiveCanvas(code, { tokens: { "sol-blue": "#123456" }, theme: "dark", imageOrigins: ["https://pictures.test"] });
const frameOf = (doc: string) => new JSDOM(doc).window.document.querySelector("iframe")!;

test("a canvas is live once its script is whole, or when an element carries a handler", () => {
  expect(isLiveCanvas("<div>still</div>")).toBe(false);
  expect(isLiveCanvas("<p>the onload = \"x\" attribute</p>")).toBe(false);
  expect(isLiveCanvas("<div></div><script>let a")).toBe(false);
  expect(isLiveCanvas("<script>1</script><script type=module>let a")).toBe(false);
  expect(isLiveCanvas("<div></div><script>1</script>")).toBe(true);
  expect(isLiveCanvas("<script>x='<script>'+1</script>")).toBe(true);
  for (const tag of ['<button onclick="go()">', "<button onclick='go()'>", "<button value=1 onclick=this.value++>", '<button title="a > b" onclick=go()>', '<button title="x"onclick=go()>', "<svg/onload=go()>"]) expect([tag, isLiveCanvas(tag)]).toEqual([tag, true]);
  const start = performance.now();
  for (const hostile of ["<a " + "onx=1 ".repeat(50_000), '<a "' + '<a ""'.repeat(50_000), "<a" + " ".repeat(200_000)]) expect(isLiveCanvas(hostile)).toBe(false);
  expect(performance.now() - start).toBeLessThan(2_000);
  for (const text of ['<p title="set online = yes">x</p>', "<p data-tip='turn onto = x'>x</p>", "<p>one = 1, on = 2</p>", "<button onclick=go("]) expect([text, isLiveCanvas(text)]).toEqual([text, false]);
});

test("a whole HTML page gets a document of its own, with its own margins, once it is complete", () => {
  const page = '<!doctype html><html lang="en"><head><style>body{background:teal}</style></head><body class="p"><h1>Hi</h1></body></html>';
  expect(isLiveCanvas(page)).toBe(true);
  expect(isLiveCanvas(page.replace("</html>", ""))).toBe(false);
  expect(isLiveCanvas("<p>about &lt;html&gt;</p>")).toBe(false);
  const inner = (code: string) => new JSDOM(frameOf(build(code)).getAttribute("srcdoc")!).window.document;
  expect(inner(page).body.className).toBe("p");
  expect(inner(page).documentElement.lang).toBe("en");
  expect(inner(page).querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull();
  expect(inner(page).head.innerHTML).not.toContain("body{margin:0");
  expect(inner("<p>part</p><script>1</script>").head.innerHTML).toContain("body{margin:0;padding:0}");
});

test("a page with a closed picture and no code stays a still canvas; code in it makes it live", () => {
  const img = `<img src="https://codecast.sh/i/${"ab".repeat(16)}">`;
  const page = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;
  expect(isLiveCanvas(img)).toBe(false);
  expect(isLiveCanvas(page(img))).toBe(false);
  expect(isLiveCanvas(page(`${img}<script>1</script>`))).toBe(true);
  expect(isLiveCanvas(page(`${img}<p onclick=go()>x</p>`))).toBe(true);
  expect(isLiveCanvas(page('<img src="https://pictures.test/open.png">'))).toBe(true);
});

test("the canvas runs in a frame inside ours, neither with codecast's origin, and both hold the policy that keeps it there", () => {
  const outer = build('<p title="a & b">"quoted"</p><script>window.x = "&lt;"</script>');
  const frame = frameOf(outer);
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  const inner = frame.getAttribute("srcdoc")!;
  expect(inner).toContain('<p title="a & b">"quoted"</p><script>window.x = "&lt;"</script>');
  for (const html of [outer, inner]) {
    const policy = new JSDOM(html).window.document.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute("content")!;
    const rules = Object.fromEntries(policy.split("; ").map((r) => [r.split(" ")[0], r.split(" ").slice(1)]));
    expect(rules["default-src"]).toEqual(["'none'"]);
    // What stops a canvas from navigating itself to an address with its data in it.
    expect(rules["frame-src"]).toEqual(["'none'"]);
    expect(rules["form-action"]).toEqual(["'none'"]);
    expect(rules["connect-src"]!.every((s) => /^(data:|blob:|https:\/\/(cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|unpkg\.com|esm\.sh))$/.test(s))).toBe(true);
    expect(rules["img-src"]).toContain("https://pictures.test");
  }
  // The policy and the runtime come before the canvas's first byte.
  expect(inner.indexOf("Content-Security-Policy")).toBeLessThan(inner.indexOf("quoted"));
  expect(inner.indexOf("RTCPeerConnection")).toBeLessThan(inner.indexOf("quoted"));
  expect(inner).toContain("--sol-blue:#123456");
});

/** The shadow attributes a template would still carry once a browser has parsed `html`. */
const parser = new JSDOM("").window.document;
const shadowed = (html: string) => {
  const all = (root: ParentNode): Element[] => [...root.querySelectorAll("template")].flatMap((t) => [t, ...all(t.content)]);
  const box = parser.createElement("div");
  box.innerHTML = html;
  return all(box).flatMap((t) => t.getAttributeNames().filter((n) => n.startsWith("shadowroot")));
};

test("a declarative shadow root, where the runtime could not see a frame, is defused", () => {
  const inner = frameOf(build('<div><template shadowrootmode="closed"><iframe srcdoc="x"></iframe></template></div><script>1</script>')).getAttribute("srcdoc")!;
  expect(shadowed(inner)).toEqual([]);
  expect(inner).toContain('<template data-shadowrootmode="closed">');
  for (const html of [
    "<TEMPLATE/ShadowRootMode=open>", '<template a=">" shadowrootmode=open>', "<template a='\"' shadowrootmode='open'>", '<template a="b"shadowrootmode=open>', "<template a = b/ shadowrootmode>",
    '<!-- <template a=" --><template shadowrootmode=open>', '<p title="<template b=\'"><template shadowrootmode=open>',
  ]) {
    expect([html, shadowed(html).length]).toEqual([html, 1]);
    expect([html, shadowed(defuseShadowTemplates(html).html)]).toEqual([html, []]);
  }
});

test("no arrangement of tags, quotes and comments brings a declarative shadow root past the renaming", () => {
  const parts = ["<template", "shadowrootmode", " ", "/", "=", '"', "'", ">", "a", "\n", "<!--", "-->", "<p", "<script>", "</script>", "</template>"];
  let seed = 7, live = 0;
  const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let html = "", safe = "";
  for (let i = 0; i < 20_000; i++) {
    const code = Array.from({ length: 6 + pick(8) }, () => parts[pick(3) ? pick(8) : pick(parts.length)]).join("") + ">";
    if (shadowed(code).length) live++;
    const out = defuseShadowTemplates(code).html;
    if (shadowed(out).length) { html = code; safe = out; break; }
  }
  expect([html, safe]).toEqual(["", ""]);
  expect(live).toBeGreaterThan(200);
}, 30_000);

test("a script and a text keep their shadowRoot, in the page and in what a script writes", async () => {
  const text = '<p>shadowRoot = open</p><div id="host"></div><template id="t"><b>x</b></template>';
  const script = 'const shadowRoot = document.getElementById("host").attachShadow({mode:"open"}); shadowRoot.append(document.getElementById("t").content.cloneNode(true)); window.drawn = host.shadowRoot.innerHTML; const shadowrootmode = 1';
  const inner = frameOf(build(`${text}<script>${script}</script>`)).getAttribute("srcdoc")!;
  expect(inner).toContain(`${text}<script>${script}</script>`);
  const dom = new JSDOM(inner.replace(/<meta http-equiv[^>]*>/, ""), { runScripts: "dangerously", url: "https://canvas.test", beforeParse(w: any) { w.ResizeObserver = class { observe() {} }; } });
  await new Promise((r) => setTimeout(r, 20));
  expect((dom.window as any).drawn).toBe("<b>x</b>");
  dom.window.close();

  const written: string[] = [];
  const write = writeDefused((html) => written.push(html));
  write("<p>shadowRoot = 1</p>");
  expect(written.join("")).toBe("<p>shadowRoot = 1</p>");
  // A tag that comes in pieces reaches the parser whole, or not at all.
  for (const piece of ["<i>a</i><tem", "plate ", "a='>", "' shadow", "rootmode=open", "><b>c</b>", "<template shadowrootmode="]) write(piece);
  expect(written.join("")).toBe("<p>shadowRoot = 1</p><i>a</i><template a='>' data-shadowrootmode=open><b>c</b>");
});

test("a long hostile canvas is scanned once", () => {
  const start = performance.now();
  for (const html of ['<template "'.repeat(40_000), "<template a='".repeat(40_000), "<template shadowrootmode ".repeat(20_000), "<templat".repeat(60_000)]) writeDefused(() => {})(html);
  expect(performance.now() - start).toBeLessThan(2_000);
});

test("the runtime takes away WebRTC and child frames, and reports a pressed link and a failure", async () => {
  const inner = frameOf(build('<a id="l" href="https://codecast.sh/tasks/ct-1">t</a><div class="cast-tabs"><section data-tab="A">a</section><section data-tab="B">b</section></div><script>window.ran = typeof RTCPeerConnection; localStorage.setItem("k", "v"); window.kept = localStorage.getItem("k"); nope()</script>')).getAttribute("srcdoc")!;
  const said: any[] = [];
  const dom = new JSDOM(inner.replace(/<meta http-equiv[^>]*>/, ""), {
    runScripts: "dangerously", url: "https://canvas.test",
    beforeParse(w: any) {
      w.RTCPeerConnection = class {};
      w.ResizeObserver = class { observe() {} };
      w.postMessage = (m: unknown) => said.push(m);
    },
    virtualConsole: new (await import("jsdom")).VirtualConsole(),
  });
  const w = dom.window as any;
  await new Promise((r) => setTimeout(r, 20));
  expect(w.ran).toBe("undefined");
  expect(w.kept).toBe("v");
  expect(w.document.querySelectorAll(".cast-tabs-bar button").length).toBe(2);
  expect(w.document.querySelector(".cc-canvas-error").textContent).toContain("nope");
  w.document.body.append(w.document.createElement("iframe"));
  const host = w.document.createElement("div");
  w.document.body.append(host);
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = "<p><iframe></iframe></p>";
  await new Promise((r) => setTimeout(r, 5));
  expect(w.document.querySelector("iframe")).toBeNull();
  expect(shadow.querySelector("iframe")).toBeNull();
  let wheels = 0;
  w.document.body.addEventListener("wheel", () => wheels++);
  const wheel = (init = {}) => w.document.body.dispatchEvent(new w.WheelEvent("wheel", { bubbles: true, ...init }));
  w.document.hasFocus = () => false;
  wheel();
  expect(wheels).toBe(0);
  wheel({ ctrlKey: true });
  w.document.hasFocus = () => true;
  wheel();
  expect(wheels).toBe(2);
  w.document.querySelector("#l").click();
  expect(said).toContainEqual({ type: "codecast:canvas-link", href: "https://codecast.sh/tasks/ct-1" });
  dom.window.close();
});

/** Presses each link in a canvas and passes what its runtime says through the outer page's own script. */
async function pressed(hrefs: string[], { alone, active = true }: { alone: boolean; active?: boolean }): Promise<string[]> {
  const outer = build(hrefs.map((h) => `<a href="${h}">x</a>`).join("") + "<script>1</script>");
  const said: unknown[] = [];
  const dom = new JSDOM(frameOf(outer).getAttribute("srcdoc")!.replace(/<meta http-equiv[^>]*>/, ""), {
    runScripts: "dangerously", url: "https://canvas.test",
    beforeParse(w: any) { w.ResizeObserver = class { observe() {} }; w.postMessage = (m: unknown) => said.push(m); },
  });
  await new Promise((r) => setTimeout(r, 20));
  for (const a of dom.window.document.querySelectorAll("a")) a.click();
  dom.window.close();

  const out: string[] = [];
  const inner = {};
  const self: any = {};
  self.parent = alone ? self : { postMessage: (m: any) => out.push(m.href) };
  let hear: (e: unknown) => void = () => {};
  new Function("window", "innerWidth", "innerHeight", "addEventListener", "document", "navigator", "location", new JSDOM(outer).window.document.querySelector("body > script")!.textContent!)(
    self, 400, 400, (type: string, fn: typeof hear) => { if (type === "message") hear = fn; },
    { querySelector: () => ({ contentWindow: inner }) }, { userActivation: { isActive: active } }, { set href(to: string) { out.push(to); } },
  );
  for (const data of said as any[]) if (data?.type === "codecast:canvas-link") hear({ source: inner, data });
  return out;
}

test("a pressed link gets out of the canvas, a path in codecast too, and nothing else does", async () => {
  const links = ["/tasks/ct-42", "https://codecast.sh/tasks/ct-42", "mailto:alex@acme.dev", "//evil.test/x", "javascript:alert(1)", "tasks/ct-42"];
  const web = await pressed(links, { alone: false });
  expect(web).toEqual(["/tasks/ct-42", "https://codecast.sh/tasks/ct-42", "mailto:alex@acme.dev"]);
  expect(web.slice(0, 2).map(canvasHrefToRoute)).toEqual(["/tasks/ct-42", "/tasks/ct-42"]);
  // The phone's web view, which hands every address on to the app.
  expect(await pressed(links, { alone: true })).toEqual(["https://codecast.sh/tasks/ct-42", "https://codecast.sh/tasks/ct-42", "mailto:alex@acme.dev"]);
  expect(await pressed(links, { alone: false, active: false })).toEqual([]);
});

test("the committed runtime is built from its sources (bun packages/web/scripts/build-canvas-runtime.mjs)", async () => {
  expect(readFileSync(new URL("../../../shared/render/liveCanvasRuntimeSource.ts", import.meta.url), "utf8")).toBe(await buildCanvasRuntime());
});
