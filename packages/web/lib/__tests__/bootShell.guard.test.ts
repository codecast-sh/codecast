import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";

// BOOT SHELL GUARD.
//
// index.html hid its boot loader with `#root:not(:empty) ~ #boot-shell`. One
// sibling combinator matched against body's children sets a sticky flag on
// body in Blink, and from then on every element inserted at body's start
// restyled the whole document: Radix inserts a focus guard there on every
// popover, menu and dialog open and close, ~11k elements and ~100 ms each in
// Chrome on /priorities. The loader is now hidden by an inline script, and the
// two server paths that draw into #root before any script (share SSR, the SEO
// prerender) send it already hidden.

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
