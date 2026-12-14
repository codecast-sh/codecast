// Opening and choosing from a dropdown menu restyles the menu, not the page
// (ct-111087). In the inbox, a press on Group by froze the page for 300 ms and
// a pick for 500 ms, most of it style and layout the press forced; the person
// clicked three times before the menu answered.
//
// Run: bun perf/menuRestyle.ts (from packages/web). It builds
// perf/menuRestyle/page.tsx, opens it in headless Chrome (CHROME overrides the
// binary), presses each menu's trigger and then its first item under a
// DevTools trace, and counts the elements each style recalculation touched.
// Counts, not milliseconds, so a slow machine passes the same as a fast one:
// the page holds about 12,000 elements and a menu is a few dozen, so a press
// that restyles more than ELEMENT_BUDGET of them restyled the page.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ELEMENT_BUDGET = 500;
const MENUS = [
  { name: "Group by (inbox rail)", trigger: "[data-sv-group-menu]" },
  { name: "a plain shared dropdown", trigger: "[data-plain-menu]" },
];

const CHROME = process.env.CHROME
  ?? ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
    .find((c) => c.startsWith("/") ? existsSync(c) : Bun.which(c));
if (!CHROME) throw new Error("no Chrome found: set CHROME to its binary");

const out = mkdtempSync(join(tmpdir(), "menu-restyle-"));
const built = await Bun.build({
  entrypoints: [join(import.meta.dir, "menuRestyle/page.tsx")],
  outdir: out,
  target: "browser",
  naming: "[name].[ext]",
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env": JSON.stringify({ VITE_CONVEX_URL: "https://example.invalid", MODE: "production", PROD: true, DEV: false }) },
  external: ["@tiptap/pm/collab"],
  throw: false,
});
if (!built.success) throw new Error(built.logs.map(String).join("\n"));
writeFileSync(join(out, "index.html"), `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="page.css"><style>:root{--row-fg:#333}.probe-row{color:var(--row-fg);padding:2px 8px}</style>
</head><body><div id="root"></div><script type="module" src="page.js"></script></body></html>`);
const server = Bun.serve({ port: 0, fetch: (req) => { const f = Bun.file(join(out, new URL(req.url).pathname)); return f.size ? new Response(f) : new Response("", { status: 404 }); } });

const port = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${join(out, "profile")}`, "--no-first-run", "--no-default-browser-check", "--window-size=1280,860", "about:blank"], { stdio: "ignore" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type TraceEvent = { name: string; ph: string; ts: number; dur?: number; pid: number; tid: number; args?: { elementCount?: number; data?: { type?: string } } };
let socket: WebSocket | undefined;
for (let i = 0; i < 200 && !socket; i++) {
  try {
    const page = ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>).find((t) => t.type === "page");
    if (page) socket = new WebSocket(page.webSocketDebuggerUrl);
  } catch { /* not up yet */ }
  if (!socket) await sleep(100);
}
if (!socket) throw new Error("Chrome's DevTools port never opened");
const ws = socket;
await new Promise((r) => ws.addEventListener("open", r));
let nextId = 0;
const pending = new Map<number, (m: { result?: any; error?: { message: string } }) => void>();
const events: TraceEvent[] = [];
const exceptions: string[] = [];
let traceDone: (() => void) | undefined;
ws.addEventListener("message", ({ data }) => {
  const m = JSON.parse(String(data));
  if (m.id) { pending.get(m.id)?.(m); pending.delete(m.id); }
  else if (m.method === "Tracing.dataCollected") events.push(...m.params.value);
  else if (m.method === "Tracing.tracingComplete") traceDone?.();
  else if (m.method === "Runtime.exceptionThrown") exceptions.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
});
const send = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result?.value;

async function click(selector: string) {
  const box = JSON.parse(await evaluate(`JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect() ?? null)`));
  if (!box) throw new Error(`nothing on the page matches ${selector}`);
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2, button: "left", clickCount: 1 };
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
}

/** The elements each style recalculation touched while `act` ran and the page settled. */
async function restyles(act: () => Promise<void>) {
  await evaluate("document.body.offsetHeight");
  events.length = 0;
  await send("Tracing.start", { traceConfig: { includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline"] }, transferMode: "ReportEvents" });
  await sleep(150);
  await act();
  await sleep(600);
  const done = new Promise<void>((r) => (traceDone = r));
  await send("Tracing.end");
  await done;
  const recalcs = events.filter((e) => e.name === "UpdateLayoutTree" && e.ph === "X");
  return { counts: recalcs.map((e) => e.args?.elementCount ?? 0), ms: recalcs.reduce((sum, e) => sum + (e.dur ?? 0), 0) / 1000 };
}

const failures: string[] = [];
try {
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${server.port}/index.html` });
  for (let i = 0; i < 200 && !(await evaluate("document.querySelectorAll('.probe-row').length === 3000")); i++) await sleep(100);
  if (exceptions.length) throw new Error(`the page threw while loading:\n${exceptions.join("\n")}`);
  const elements = await evaluate("document.getElementsByTagName('*').length");
  console.log(`page: ${elements} elements; budget: a press restyles at most ${ELEMENT_BUDGET}`);
  await sleep(500);

  for (const menu of MENUS) {
    // Not modal, the pointer resting on the trigger reaches it: its tooltip
    // must stay shut, or the first Escape closes the tooltip, not the menu.
    // First, while the trigger has never been hovered: ShortcutTooltip opens
    // its first label on a timer of its own.
    await click(menu.trigger);
    await sleep(600);
    for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(300);
    const dismissed = !(await evaluate("!!document.querySelector('[role=menu]')")) && await evaluate(`!!document.activeElement?.closest(${JSON.stringify(menu.trigger)})`);
    console.log(`${dismissed ? "pass" : "FAIL"}  ${menu.name}, Escape: one press closes the menu and focus returns to its trigger`);
    if (!dismissed) { failures.push(`${menu.name}, Escape`); await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); }
    await sleep(300);
    const open = await restyles(() => click(menu.trigger));
    if (!(await evaluate("!!document.querySelector('[role=menu]')"))) throw new Error(`${menu.name}: the press did not open the menu`);
    const pick = await restyles(() => click("[role=menu] [role=menuitem]"));
    if (await evaluate("!!document.querySelector('[role=menu]')")) throw new Error(`${menu.name}: choosing an item did not close the menu`);
    for (const [step, r] of [["open", open], ["choose", pick]] as const) {
      const worst = Math.max(0, ...r.counts);
      const ok = worst <= ELEMENT_BUDGET;
      console.log(`${ok ? "pass" : "FAIL"}  ${menu.name}, ${step}: the largest style recalculation touched ${worst} elements (${r.counts.length} recalculations, ${r.ms.toFixed(1)} ms of style)`);
      if (!ok) failures.push(`${menu.name}, ${step}`);
    }
    await sleep(300);
  }
} finally {
  chrome.kill();
  server.stop(true);
  ws.close();
  rmSync(out, { recursive: true, force: true });
}
if (failures.length) {
  console.log(`\n${failures.length} step(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
