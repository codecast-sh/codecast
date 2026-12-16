// The previous/next pill in a decision's header (DecisionPlace) is three
// controls in one rounded frame: step back, open every decision, step on. A
// click anywhere inside the frame must land on one of them; a pill whose
// controls leave bands of bare frame between and around them, or a
// clickless border at its edge, swallows clicks (ct-112173: two clicks
// missed before the third reached the list).
//
// Hit areas are layout, which jsdom does not do, so this lays the real markup
// out in headless Chrome with the project's own Tailwind build of its classes
// and probes it with elementFromPoint. Skipped where no Chrome is installed.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import postcss from "postcss";
import tailwind from "tailwindcss";
import tailwindConfig from "../../../tailwind.config";
import { DecisionPlace } from "../DecisionPlace";

const CHROME = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);

// WCAG 2.5.8's minimum target size.
const MIN_TARGET = 24;

async function layOut(markup: string) {
  const css = await postcss([tailwind({ ...tailwindConfig, content: [{ raw: markup, extension: "html" }] })])
    .process("@tailwind base; @tailwind components; @tailwind utilities;", { from: undefined });
  const probe = `
    const pill = document.querySelector("[data-decision-place]");
    const r = pill.getBoundingClientRect();
    const dead = [];
    // Every whole pixel of the pill's border box, its frame and the rounded
    // ends included. A pixel centre outside the rounded ends is not in the
    // pill at all.
    const rad = r.height / 2, cy = r.top + rad, lx = r.left + rad, rx = r.right - rad;
    for (let y = Math.floor(r.top) + 0.5; y < r.bottom; y++) {
      for (let x = Math.floor(r.left) + 0.5; x < r.right; x++) {
        if (y < r.top || x < r.left) continue;
        if (x < lx && Math.hypot(x - lx, y - cy) >= rad) continue;
        if (x > rx && Math.hypot(x - rx, y - cy) >= rad) continue;
        const hit = document.elementFromPoint(x, y);
        if (!hit) throw new Error("probe left the viewport at " + x + "," + y);
        // Bare frame: the pill itself, not one of its controls or its count.
        if (hit === pill) dead.push([Math.round(x - r.left), Math.round(y - r.top)]);
      }
    }
    const targets = [...pill.querySelectorAll("button, a")].map(el => {
      const b = el.getBoundingClientRect();
      return { name: el.getAttribute("aria-label") || el.innerText.trim(), width: b.width, height: b.height };
    });
    // A control's focus ring is drawn outside it, and every control reaches
    // the pill's edge, so a frame that clips its overflow cuts the ring.
    const clips = getComputedStyle(pill).overflow !== "visible";
    document.body.setAttribute("data-result", JSON.stringify({ width: r.width, height: r.height, dead, targets, clips }));
  `;
  const html = `<!DOCTYPE html><html><head><style>${css.css}\n.decision-head-short { display: none; }</style></head>`
    + `<body style="margin:20px;font-family:monospace"><div style="display:flex">${markup}</div>`
    + `<script>${probe}</script></body></html>`;
  const dir = mkdtempSync(join(tmpdir(), "decision-place-"));
  const file = join(dir, "pill.html");
  writeFileSync(file, html);
  const proc = Bun.spawnSync([CHROME!, "--headless=new", "--no-sandbox", "--disable-gpu",
    `--user-data-dir=${join(dir, "profile")}`, "--window-size=800,600", "--dump-dom", `file://${file}`]);
  const dom = proc.stdout.toString();
  const m = dom.match(/data-result="([^"]*)"/);
  if (!m) throw new Error(`Chrome produced no layout: ${proc.stderr.toString().slice(-800)}`);
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&")) as {
    width: number; height: number; dead: [number, number][]; targets: { name: string; width: number; height: number }[]; clips: boolean;
  };
}

const noop = () => {};

describe.skipIf(!CHROME)("DecisionPlace hit areas", () => {
  for (const [label, props] of [
    ["walking the queue", { position: 11, total: 67, queue: true, onPrev: noop, onNext: noop }],
    ["the first decision in the queue", { position: 1, total: 67, queue: true, onNext: noop }],
    ["the last decision in the queue", { position: 67, total: 67, queue: true, onPrev: noop }],
    ["a thread's own asks", { position: 2, total: 3, onPrev: noop, onNext: noop }],
  ] as const) {
    test(`${label}: no point inside the pill is bare frame, each control is at least ${MIN_TARGET}x${MIN_TARGET}px, and focus rings are not clipped`, async () => {
      const result = await layOut(renderToStaticMarkup(<MemoryRouter><DecisionPlace {...props} /></MemoryRouter>));
      const short = result.targets.filter(t => t.width < MIN_TARGET || t.height < MIN_TARGET);
      expect({ deadPixels: result.dead.length, firstDead: result.dead.slice(0, 5), shortTargets: short, clipsFocusRings: result.clips })
        .toEqual({ deadPixels: 0, firstDead: [], shortTargets: [], clipsFocusRings: false });
    }, 30_000);
  }
});
