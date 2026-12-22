import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { JSDOM } from "jsdom";

// BODY RESTYLE GUARD.
//
// When Blink evaluates a sibling combinator (`~`, `+`) at one of body's
// children, it sets a flag on body that never clears, and from then on every
// element inserted before #root (Radix puts a focus guard at body's start on
// every popover, menu and dialog open and close) restyles all of #root: ~11-15k
// elements and ~100-130 ms each in Chrome on /priorities. Two rules did it:
// - index.html hid its boot loader with `#root:not(:empty) ~ #boot-shell`. The
//   loader is now hidden by an inline script, and the two server paths that
//   draw into #root before any script (share SSR, the SEO prerender) send it
//   already hidden.
// - changeCard.css had `.cc-verdict-bar ~ * .cc-inline`: for any .cc-inline on
//   the page, Blink tries every ancestor as the `*`, up to #root.
// Tailwind's generated sibling rules (space-y, divide, prose) are keyed by a
// parent class and never reach body's children; they are not in source.
//
// The same happens with :first-child. Once Blink has evaluated :first-child at
// one of body's children (the flag on body never clears either), an element
// inserted at body's start re-matches every ":first-child X" rule whose X is a
// bare type or `*` (`> div:first-child span`, Tailwind's
// `[&>li:first-child>*]:…`) over all of #root: 33-88 ms per rule, ~90 ms in
// all on /priorities. index.html keeps an empty #body-start ahead of #root, so
// #root's position never changes and an insert at body's start invalidates
// nothing.

const WEB = join(import.meta.dir, "..", "..");
const html = readFileSync(join(WEB, "index.html"), "utf8");
const share = readFileSync(join(WEB, "server", "share.ts"), "utf8");
const prerender = readFileSync(join(WEB, "scripts", "prerender.mjs"), "utf8");

const TAG = '<div id="boot-shell">';
const HIDDEN = '<div id="boot-shell" data-hidden="true">';

/** Every selector in the CSS held by `source`'s <style> blocks and CSS-looking template strings. */
function selectors(source: string): string[] {
  const css = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  return [...css.matchAll(/([^{}@;]+)\{/g)].flatMap((m) => m[1].split(",").map((s) => s.trim())).filter(Boolean);
}

/** A sibling combinator (`~` or `+`) in a selector that names #root or #boot-shell. */
function siblingRuleOnShell(selector: string): boolean {
  if (!/#root\b|#boot-shell\b/.test(selector)) return false;
  let bare = selector.replace(/\[[^\]]*\]/g, "");
  while (/\([^()]*\)/.test(bare)) bare = bare.replace(/\([^()]*\)/g, "");
  return /[~+]/.test(bare);
}

/** Splits a selector into compounds and combinators at the top level. */
function splitTop(sel: string): string[] {
  const parts: string[] = [];
  let depth = 0, br = 0, cur = "";
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (ch === "\\") { cur += ch + sel[++i]; continue; }
    if (ch === "(") depth++; else if (ch === ")") depth--; else if (ch === "[") br++; else if (ch === "]") br--;
    if (depth === 0 && br === 0 && /[\s>+~]/.test(ch)) {
      let j = i, comb = " ";
      while (j < sel.length && /[\s>+~]/.test(sel[j])) { if (!/\s/.test(sel[j])) comb = sel[j]; j++; }
      if (cur) parts.push(cur, comb);
      cur = ""; i = j - 1; continue;
    }
    cur += ch;
  }
  if (cur) parts.push(cur); else if (parts.length) parts.pop();
  return parts;
}

/** A compound Blink can key by class, id or attribute (not a tag, `*` or a bare pseudo-class). */
const keyed = (compound: string) => {
  let s = compound.replace(/\\./g, "x");
  while (/\([^()]*\)/.test(s)) s = s.replace(/\([^()]*\)/g, "");
  return /[.#[]/.test(s);
};

/** Whether matching `selector` can evaluate a sibling combinator at body's children:
 * an unkeyed compound on a sibling combinator's right that is reached by a
 * descendant combinator (every ancestor is tried), or that is the subject with
 * no keyed ancestor compound to reject it. */
function walksToBody(selector: string): boolean {
  const p = splitTop(selector.trim());
  const n = (p.length + 1) / 2;
  const comp = (k: number) => p[p.length - 1 - 2 * k];
  const combLeftOf = (k: number) => p[p.length - 2 - 2 * k];
  for (let k = 0; k < n - 1; k++) {
    if (!["~", "+"].includes(combLeftOf(k)) || keyed(comp(k))) continue;
    if (k > 0 && combLeftOf(k - 1) === " ") return true;
    if (k === 0) {
      let ancestor = false;
      for (let j = 0; j < n - 1; j++) if ([" ", ">"].includes(combLeftOf(j)) && keyed(comp(j + 1))) ancestor = true;
      if (!ancestor) return true;
    }
  }
  return false;
}

describe("boot shell", () => {
  test("no sibling rule targets body's children in index.html, the share SSR or the prerender", () => {
    for (const [name, source] of [["index.html", html], ["server/share.ts", share], ["scripts/prerender.mjs", prerender]] as const) {
      const bad = selectors(source).filter(siblingRuleOnShell);
      expect({ name, bad }).toEqual({ name, bad: [] });
    }
    // The matcher itself catches the shapes that once shipped.
    for (const s of ["#root:not(:empty) ~ #boot-shell", "#root + #boot-shell", "#root~#boot-shell", "body > #root ~ div"]) {
      expect(siblingRuleOnShell(s)).toBe(true);
    }
    expect(siblingRuleOnShell('#boot-shell[data-hidden="true"]')).toBe(false);
  });

  test("no hand-written CSS evaluates a sibling combinator at body's children", () => {
    const bad: string[] = [];
    const sources: Array<[string, string]> = [["index.html", selectors(html).join(",\n") + "{}"]];
    for (const f of new Glob("**/*.css").scanSync({ cwd: WEB })) {
      if (f.includes("node_modules") || f.startsWith("dist")) continue;
      sources.push([f, readFileSync(join(WEB, f), "utf8")]);
    }
    for (const [name, raw] of sources) {
      const css = raw.replace(/\/\*[\s\S]*?\*\//g, "");
      for (const m of css.matchAll(/([^{};]+)\{/g)) {
        const head = m[1].trim();
        if (head.startsWith("@")) continue;
        for (const s of head.split(/,(?![^(]*\))/)) if (/[~+]/.test(s) && walksToBody(s)) bad.push(`${name}: ${s.trim()}`);
      }
    }
    expect(bad).toEqual([]);
    // The shapes that shipped, and ones that stay safe. (A keyed rule whose
    // subject is itself one of body's children, as the boot loader's was, is the
    // test above's.)
    for (const s of [".cc-verdict-bar ~ * .cc-inline", "* + *", "div ~ :not([hidden])", "h4 + * .x"]) expect({ s, hit: walksToBody(s) }).toEqual({ s, hit: true });
    for (const s of [".cc-verdict-bar ~ * > .decision-sheet-context > .cc-inline", ".space-y-2 > :not([hidden]) ~ :not([hidden])", ".a + .b", "[data-x] ~ [data-y] .z", ".prose :where(h4 + *)"]) expect({ s, hit: walksToBody(s) }).toEqual({ s, hit: false });
  }, 120_000);

  test("#root is never body's first element: #body-start, empty, comes first", () => {
    const body = new JSDOM(html).window.document.body;
    const first = body.firstElementChild!;
    expect(first.id).toBe("body-start");
    expect(first.childNodes.length).toBe(0);
    expect(first.nextElementSibling!.id).toBe("root");
    // The share SSR and the prerender split index.html at the root tag, so what precedes it reaches both.
    expect(html.indexOf('<div id="body-start" hidden></div>')).toBeLessThan(html.indexOf('<div id="root">'));
  });

  test("the share SSR and the prerender send the loader hidden after markup that drew", () => {
    expect(html.split(TAG).length).toBe(2);
    expect(share).toContain(`'${TAG}'`);
    expect(share).toContain(`'${HIDDEN}'`);
    expect(share).toMatch(/markup \? shell\.midHidden : shell\.mid/);
    expect(prerender).toContain(`'${TAG}'`);
    expect(prerender).toContain(`'${HIDDEN}'`);
    expect(prerender).toMatch(/\.replace\(BOOT_SHELL_TAG, BOOT_SHELL_HIDDEN\)/);
  });

  test("the inline script hides the loader while #root holds anything, and shows it again when #root empties", async () => {
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("boot-shell") && s.includes("MutationObserver"));
    expect(script).toBeDefined();
    const flush = () => new Promise((r) => setTimeout(r, 0));

    const cold = new JSDOM(`<body><div id="root"></div>${TAG}</div></body>`, { runScripts: "outside-only" });
    cold.window.eval(script!);
    const shell = cold.window.document.getElementById("boot-shell")!;
    const root = cold.window.document.getElementById("root")!;
    expect(shell.getAttribute("data-hidden")).toBeNull();
    root.appendChild(cold.window.document.createComment("not drawn"));
    await flush();
    expect(shell.getAttribute("data-hidden")).toBeNull();
    root.appendChild(cold.window.document.createElement("div"));
    await flush();
    expect(shell.getAttribute("data-hidden")).toBe("true");
    root.replaceChildren();
    await flush();
    expect(shell.getAttribute("data-hidden")).toBeNull();
    cold.window.close();

    const drawn = new JSDOM(`<body><div id="root"><main>shared</main></div>${TAG}</div></body>`, { runScripts: "outside-only" });
    drawn.window.eval(script!);
    expect(drawn.window.document.getElementById("boot-shell")!.getAttribute("data-hidden")).toBe("true");
    drawn.window.close();
  });
});
