// The reading copy every published page carries (convex lib/pageReading.ts),
// run in a DOM the way the Readwise extension meets it: the extension's class
// on <html> turns it on, taking the class away turns it off. It lives here
// because jsdom is web's dependency.
import { afterEach, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { PAGE_READING_SCRIPT } from "@codecast/convex/convex/lib/pageReading";

const SCRIPT = PAGE_READING_SCRIPT.slice("<script>".length, -"</script>".length);
const ACTIVE = "readwise-extension-active";
const PAGE = `<!DOCTYPE html><html><head><title>Q3 Report</title>
<style>.gone{visibility:hidden}</style></head><body>
<main><h1>Funnel friction in the third quarter</h1>
<p>Most of the revenue that goes missing leaves between the intro and the first paid call.</p></main>
<aside style="color: red;">Notes from the field</aside>
<div class="gone">A tooltip the page keeps hidden</div>
</body></html>`;

let doms: JSDOM[] = [];
afterEach(() => {
  for (const d of doms) d.window.close();
  doms = [];
});

const load = (run: boolean) => {
  const dom = new JSDOM(PAGE, { url: "https://a.codecast.sh/x1/", runScripts: "outside-only" });
  doms.push(dom);
  if (run) dom.window.eval(SCRIPT);
  return dom.window;
};
type Win = ReturnType<typeof load>;
// A turn of the event loop, so the script's MutationObservers have run.
const tick = () => new Promise((r) => setTimeout(r, 0));
// Removing a class leaves class="" behind in every DOM; that is the caller's
// write, not the script's, so the comparison ignores an empty class.
const html = (w: Win) => (w.document.head.outerHTML + w.document.body.outerHTML).replace(/ class=""/g, "");
const el = (w: Win, sel: string) => w.document.querySelector(sel) as HTMLElement;
const shown = (w: Win, sel: string) => w.getComputedStyle(el(w, sel)).visibility;

describe("the reading copy in a page", () => {
  test("without the extension it changes nothing", async () => {
    const w = load(true);
    await tick();
    expect(html(w)).toBe(html(load(false)));
  });

  test("with the extension the copy is in the HTML the extension reads, and the screen is unchanged", async () => {
    const w = load(true);
    w.document.documentElement.classList.add(ACTIVE);
    await tick();
    const out = w.document.documentElement.outerHTML;
    expect(out).toContain('<template id="__cc_read"><article><h1>Q3 Report</h1><h2>Funnel friction in the third quarter</h2>');
    expect(out).toContain("<p>Most of the revenue that goes missing leaves between the intro and the first paid call.</p>");
    // Readwise honours only inline visibility, so the page itself is hidden there…
    for (const child of Array.from(w.document.body.children)) {
      if (child.id === "__cc_read") continue;
      expect(child.getAttribute("style")).toContain("visibility: hidden");
    }
    // …and drawn on screen as before.
    expect(shown(w, "main")).toBe("visible");
    expect(shown(w, "aside")).toBe("visible");
    expect(shown(w, ".gone")).toBe("hidden");
    // The page reads its own inline visibility, never ours.
    expect(el(w, "main").style.visibility).toBe("");
  });

  test("taking the class away restores the page byte for byte", async () => {
    const w = load(true);
    const before = html(w);
    w.document.documentElement.classList.add(ACTIVE);
    await tick();
    w.document.documentElement.classList.remove(ACTIVE);
    await tick();
    expect(html(w)).toBe(before);
    // The page's style is its own again: a write lands in the attribute.
    el(w, "main").style.visibility = "hidden";
    expect(el(w, "main").getAttribute("style")).toBe("visibility: hidden;");
    el(w, "main").style.setProperty("visibility", "collapse");
    expect(el(w, "main").getAttribute("style")).toBe("visibility: collapse;");
  });

  // Most pages wrap their content (<main>, <section>); what the copy makes of
  // a grid or a <details> must not depend on that.
  test("a stat grid and a details block inside a wrapper keep their structure", async () => {
    const dom = new JSDOM(`<!DOCTYPE html><html><head><title>Q3 Report</title>
<style>.tiles{display:grid;grid-template-columns:1fr 1fr 1fr}</style></head><body><main>
<p>Most of the revenue that goes missing leaves between the intro and the first paid call.</p>
<div class="tiles"><div>Leads</div><div>Calls</div><div>Paid</div><div>3</div><div>10</div><div>17</div></div>
<details><summary>Method</summary><p>We counted every intro the team logged in the quarter and followed it to its first call.</p></details>
</main></body></html>`, { url: "https://a.codecast.sh/x1/", runScripts: "outside-only" });
    doms.push(dom);
    const w = dom.window;
    w.eval(SCRIPT);
    w.document.documentElement.classList.add(ACTIVE);
    await tick();
    const copy = (w.document.getElementById("__cc_read") as HTMLTemplateElement).innerHTML;
    expect(copy).toContain("<table><tbody><tr><td>Leads</td><td>Calls</td><td>Paid</td></tr><tr><td>3</td><td>10</td><td>17</td></tr></tbody></table>");
    expect(copy).toContain("<h3>Method</h3><p>We counted every intro");
  });

  test("the page's own changes while it is on show on screen and outlast it", async () => {
    const w = load(true);
    const ref = load(false);
    w.document.documentElement.classList.add(ACTIVE);
    await tick();
    for (const x of [w, ref]) {
      el(x, "main").style.visibility = "hidden";
      el(x, "aside").classList.add("gone");
    }
    await tick();
    expect(shown(w, "main")).toBe("hidden");
    expect(shown(w, "aside")).toBe("hidden");
    expect(el(w, "main").style.visibility).toBe("hidden");
    w.document.documentElement.classList.remove(ACTIVE);
    await tick();
    expect(html(w)).toBe(html(ref));
  });
});
