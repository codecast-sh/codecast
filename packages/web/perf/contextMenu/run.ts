// Right-click menu latency over a long conversation, measured in a real Chrome
// (ct-106293). Bundles fixture.tsx (the real ContextMenu from
// components/ui/context-menu.tsx), opens it headless, right-clicks a sidebar
// card and presses a menu item, and reads Chrome's own cumulative style and
// layout time (CDP Performance.getMetrics) across each step. Opening a menu
// lays out a 230px panel; it must not restyle or re-lay-out the conversation
// underneath it.
//
//   bun perf/contextMenu/run.ts            # asserts the budget, exits 1 over it
//   CHROME=/path/to/chrome bun perf/contextMenu/run.ts
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPS = 5;
// The acceptance line on ct-106293: an open or a press costs under 50 ms of
// style + layout, in at least 4 of 5 reps.
const BUDGET_MS = 50;
const ROWS = Number(process.env.ROWS ?? 3000);

const dir = mkdtempSync(join(tmpdir(), "ctxmenu-perf-"));
const build = await Bun.build({
  entrypoints: [join(import.meta.dir, "fixture.tsx")],
  outdir: dir,
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env": JSON.stringify({ MODE: "production", PROD: true, DEV: false, SSR: false, VITE_CONVEX_URL: "http://127.0.0.1:9" }) },
  plugins: [{
    name: "app-aliases",
    setup(b) {
      // The app's vite config swaps this radix module for its compat copy.
      // Modules the menu's imports reach that the page never runs (the
      // collaborative editor's sync) resolve to an empty module.
      b.onResolve({ filter: /^@convex-dev\/prosemirror-sync/ }, () => ({ path: "stub", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default {}; export const useTiptapSync = () => ({});", loader: "js" }));
      b.onResolve({ filter: /^@radix-ui\/react-compose-refs$/ }, () => ({ path: join(import.meta.dir, "../../src/compat/radix-compose-refs.ts") }));
    },
  }],
});
if (!build.success) { console.error(build.logs.join("\n")); process.exit(2); }
writeFileSync(join(dir, "index.html"), `<!doctype html><html><head><meta charset="utf-8"><style>${readFileSync(join(import.meta.dir, "page.css"), "utf8")}</style></head><body><div id="root"></div><script type="module" src="fixture.js"></script></body></html>`);

// Module scripts do not load from file://, so the page is served.
const server = Bun.serve({ port: 0, fetch: (req) => { const path = new URL(req.url).pathname.slice(1) || "index.html"; return existsSync(join(dir, path)) ? new Response(Bun.file(join(dir, path))) : new Response("", { status: 404 }); } });
const chrome = process.env.CHROME ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
if (!chrome) { console.error("no Chrome found; set CHROME"); process.exit(2); }
const profile = join(dir, "profile");
const proc = Bun.spawn([chrome, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--window-size=1440,900", "about:blank"], { stdout: "ignore", stderr: "ignore" });

let port = "";
for (let i = 0; i < 100 && !port; i++) {
  await Bun.sleep(100);
  try { port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch {}
}
if (!port) { proc.kill(); console.error("Chrome did not start"); process.exit(2); }
const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
const ws = new WebSocket(targets.find((t) => t.type === "page")!.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0;
const pending = new Map<number, (v: any) => void>();
ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.method === "Runtime.exceptionThrown") console.error("page error:", m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text); if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); } });
const send = (method: string, params: object = {}): Promise<any> => new Promise((res, rej) => { const id = ++seq; pending.set(id, (m) => m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
const settle = () => evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 150))))`);
const metrics = async () => Object.fromEntries((await send("Performance.getMetrics")).metrics.map((m: any) => [m.name, m.value])) as Record<string, number>;
const mouse = (type: string, x: number, y: number, button: "left" | "right") => send("Input.dispatchMouseEvent", { type, x, y, button, buttons: button === "right" ? 2 : 1, clickCount: 1 });

async function step(act: () => Promise<unknown>) {
  await settle();
  const a = await metrics();
  await act();
  await settle();
  const b = await metrics();
  const style = (b.RecalcStyleDuration - a.RecalcStyleDuration) * 1000;
  const layout = (b.LayoutDuration - a.LayoutDuration) * 1000;
  return { styleLayoutMs: Math.round(style + layout), styleMs: Math.round(style), layoutMs: Math.round(layout), layouts: b.LayoutCount - a.LayoutCount };
}

const results: { open: Awaited<ReturnType<typeof step>>; press: Awaited<ReturnType<typeof step>> }[] = [];
let exit = 0;
try {
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Performance.enable", { timeDomain: "threadTicks" });
  await send("Page.navigate", { url: `http://127.0.0.1:${server.port}/index.html?rows=${ROWS}` });
  for (let i = 0; i < 100 && !(await evaluate(`document.querySelectorAll('.msg').length`)); i++) await Bun.sleep(100);
  if (!(await evaluate(`document.querySelectorAll('.msg').length`))) throw new Error("the fixture did not render");
  console.log(`page: ${await evaluate(`document.getElementsByTagName('*').length`)} elements, ${ROWS} messages`);
  for (let r = 0; r < REPS; r++) {
    const card = await evaluate(`(() => { const b = document.querySelector('[data-card="${r + 2}"]').getBoundingClientRect(); return { x: b.left + 40, y: b.top + b.height / 2 }; })()`);
    const open = await step(async () => {
      await mouse("mousePressed", card.x, card.y, "right");
      await mouse("mouseReleased", card.x, card.y, "right");
    });
    if (!(await evaluate(`!!document.querySelector('[role="menu"]')`))) throw new Error("the menu did not open");
    const item = await evaluate(`(() => { const b = document.querySelector('[role="menuitem"]').getBoundingClientRect(); return { x: b.left + 20, y: b.top + b.height / 2 }; })()`);
    const press = await step(async () => {
      await mouse("mouseMoved", item.x, item.y, "left");
      await mouse("mousePressed", item.x, item.y, "left");
      await mouse("mouseReleased", item.x, item.y, "left");
    });
    if (await evaluate(`!!document.querySelector('[role="menu"]')`)) throw new Error("the menu did not close on the item press");
    results.push({ open, press });
    console.log(`rep ${r + 1}: open ${open.styleLayoutMs} ms style+layout (style ${open.styleMs}, layout ${open.layoutMs}, ${open.layouts} layouts) · press ${press.styleLayoutMs} ms (style ${press.styleMs}, layout ${press.layoutMs}, ${press.layouts} layouts)`);
  }
  // What the menu must still do without a modal layer: take focus, move with
  // the arrow keys, close on Esc and on a click away, and hand a right-click
  // on another card straight to that card's menu.
  const key = async (k: string, code: string, keyCode: number) => { await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: keyCode }); await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: keyCode }); };
  const at = (n: number) => evaluate(`(() => { const b = document.querySelector('[data-card="${n}"]').getBoundingClientRect(); return { x: b.left + 40, y: b.top + b.height / 2 }; })()`);
  const rightClick = async (p: { x: number; y: number }) => { await mouse("mousePressed", p.x, p.y, "right"); await mouse("mouseReleased", p.x, p.y, "right"); await settle(); };
  const isOpen = () => evaluate(`!!document.querySelector('[role="menu"]')`);
  const behaviour: [string, boolean][] = [];
  await rightClick(await at(2));
  behaviour.push(["focus moves into the menu on open", await evaluate(`!!document.activeElement?.closest('[role="menu"]')`)]);
  await key("ArrowDown", "ArrowDown", 40); await settle();
  behaviour.push(["ArrowDown highlights an item", await evaluate(`document.activeElement?.getAttribute('role') === 'menuitem'`)]);
  await key("Escape", "Escape", 27); await settle();
  behaviour.push(["Esc closes the menu", !(await isOpen())]);
  await rightClick(await at(2));
  const away = await evaluate(`(() => { const b = document.querySelector('.msg').getBoundingClientRect(); return { x: b.left + 20, y: b.top + 5 }; })()`);
  await mouse("mousePressed", away.x, away.y, "left"); await mouse("mouseReleased", away.x, away.y, "left"); await settle();
  behaviour.push(["a click away closes the menu", !(await isOpen())]);
  await rightClick(await at(2));
  await rightClick(await at(12));
  behaviour.push(["a right-click on another card opens that card's menu", (await evaluate(`document.querySelectorAll('[role="menu"]').length`)) === 1 && (await evaluate(`document.querySelector('[role="menu"]').textContent.includes('session-12')`))]);
  await key("Escape", "Escape", 27); await settle();
  for (const [name, ok] of behaviour) { console.log(`${ok ? "pass" : "FAIL"}  ${name}`); if (!ok) exit = 1; }

  const okOpen = results.filter((r) => r.open.styleLayoutMs < BUDGET_MS).length;
  const okPress = results.filter((r) => r.press.styleLayoutMs < BUDGET_MS).length;
  const need = REPS - 1;
  console.log(`${okOpen >= need ? "pass" : "FAIL"}  opening the right-click menu costs < ${BUDGET_MS} ms style+layout in ${okOpen}/${REPS} reps (need ${need})`);
  console.log(`${okPress >= need ? "pass" : "FAIL"}  pressing a menu item costs < ${BUDGET_MS} ms style+layout in ${okPress}/${REPS} reps (need ${need})`);
  if (okOpen < need || okPress < need) exit = 1;
} catch (err) {
  console.error(err);
  exit = 2;
} finally {
  ws.close();
  proc.kill();
  await proc.exited;
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(exit);
