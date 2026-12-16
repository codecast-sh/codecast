// The previous/next pill in a decision's header (DecisionPlace) is three
// controls in one rounded frame: step back, open every decision, step on. A
// click anywhere inside the frame must land on one of them; a pill whose
// controls leave bands of bare frame between and around them swallows clicks (ct-112173: two clicks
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
    const cs = getComputedStyle(pill);
    const bl = parseFloat(cs.borderLeftWidth), br = parseFloat(cs.borderRightWidth);
    const bt = parseFloat(cs.borderTopWidth), bb = parseFloat(cs.borderBottomWidth);
    const dead = [];
    // Every whole pixel inside the frame's border, rounded ends included. A
    // point outside the rounded ends is not in the pill at all, and the last
    // pixel along each curve is left out, so sub-pixel widths and the curve's
    // anti-aliasing do not count as dead space.
    const rad = (r.height - bt - bb) / 2;
    for (let y = Math.ceil(r.top + bt) + 0.5; y < r.bottom - bb; y++) {
      for (let x = Math.ceil(r.left + bl) + 0.5; x < r.right - br; x++) {
        const cy = r.top + r.height / 2, lx = r.left + bl + rad, rx = r.right - br - rad;
        if (x < lx && Math.hypot(x - lx, y - cy) > rad - 1) continue;
        if (x > rx && Math.hypot(x - rx, y - cy) > rad - 1) continue;
        const hit = document.elementFromPoint(x, y);
        if (!hit) throw new Error("probe left the viewport at " + x + "," + y);
        // Bare frame: the pill itself, not one of its controls or its count.
        if (hit === pill) dead.push([Math.round(x - r.left), Math.round(y - r.top)]);
      }
    }
    const targets = [...pill.querySelectorAll("button, a")].map(el => {
      const b = el.getBoundingClientRect();
      return { name: el.getAttribute("aria-label") || el.innerText.trim(), height: b.height };
    });
    document.body.setAttribute("data-result", JSON.stringify({ width: r.width, height: r.height, dead, targets }));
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
    width: number; height: number; dead: [number, number][]; targets: { name: string; height: number }[];
  };
}

const noop = () => {};

describe.skipIf(!CHROME)("DecisionPlace hit areas", () => {
  for (const [label, props] of [
    ["walking the queue", { position: 11, total: 67, queue: true, onPrev: noop, onNext: noop }],
    ["a thread's own asks", { position: 2, total: 3, onPrev: noop, onNext: noop }],
  ] as const) {
    test(`${label}: no point inside the pill is bare frame, and each control is at least ${MIN_TARGET}px tall`, async () => {
      const result = await layOut(renderToStaticMarkup(<MemoryRouter><DecisionPlace {...props} /></MemoryRouter>));
      const short = result.targets.filter(t => t.height < MIN_TARGET);
      expect({ pill: `${result.width}x${result.height}`, deadPixels: result.dead.length, firstDead: result.dead.slice(0, 5), shortTargets: short })
        .toEqual({ pill: `${result.width}x${result.height}`, deadPixels: 0, firstDead: [], shortTargets: [] });
    }, 30_000);
  }
});
