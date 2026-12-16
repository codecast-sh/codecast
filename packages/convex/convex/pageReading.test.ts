import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { brandArtifactHtml } from "./artifactPages";
import { PAGE_READING_SCRIPT } from "./lib/pageReading";

const SCRIPT = PAGE_READING_SCRIPT.slice("<script>".length, -"</script>".length);

describe("a branded page as Readwise saves it", () => {
  const opts = { title: "Q3 Report", author: "Ashot", updatedAt: 1700000000000, shareUrl: "https://codecast.sh/a/x1" };

  // Readwise saves the page with its extension and reads the publish date
  // from this tag; without it, it guessed a date out of the page's text.
  test("og meta carries the version's publish time", () => {
    const out = brandArtifactHtml("<html><head></head><body></body></html>", opts);
    expect(out).toContain('<meta property="article:published_time" content="2023-11-14T22:13:20.000Z">');
  });

  // The reading copy (lib/pageReading.ts) rides on every branded page, after
  // the bar, and answers the Readwise extension's class on <html>.
  test("ships the reading-copy script after the bar", () => {
    const out = brandArtifactHtml("<html><head></head><body><h1>hi</h1></body></html>", opts);
    const at = out.indexOf("readwise-extension-active");
    expect(at).toBeGreaterThan(out.indexOf('id="__cc_bar"'));
    expect(at).toBeLessThan(out.indexOf("<h1>hi</h1>"));
    expect(out).toContain('"__cc_read"');
  });

  test("the script closes its own tag only once", () => {
    expect(SCRIPT).not.toContain("</script");
  });
});

// The script run in a DOM, the way the extension meets it: a class on <html>
// turns it on, taking the class away turns it off.
describe("the reading copy in a page", () => {
  const PAGE = `<!DOCTYPE html><html><head><title>Q3 Report</title>
<style>.gone{visibility:hidden}</style></head><body>
<main><h1>Funnel friction in the third quarter</h1>
<p>Most of the revenue that goes missing leaves between the intro and the first paid call.</p>
<div>Intros</div></main>
<aside style="color: red;">Notes from the field</aside>
<div class="gone">A tooltip the page keeps hidden</div>
</body></html>`;

  let win: Window | null = null;
  afterEach(async () => {
    await win?.happyDOM.close();
    win = null;
  });

  const load = (run: boolean) => {
    const w = new Window({ url: "https://a.codecast.sh/x1/" });
    w.document.write(PAGE);
    if (run) {
      const names = ["window", "document", "getComputedStyle", "MutationObserver", "CSSStyleDeclaration", "Blob", "URL", "location", "setTimeout", "clearTimeout"];
      new Function(...names, SCRIPT)(w, w.document, w.getComputedStyle.bind(w), w.MutationObserver, w.CSSStyleDeclaration, w.Blob, w.URL, w.location, w.setTimeout.bind(w), w.clearTimeout.bind(w));
    }
    return w;
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  // The extension's own class leaves class="" on <html>; the rest is ours to keep.
  const html = (w: Window) => w.document.head.outerHTML + w.document.body.outerHTML;
  const shown = (w: Window, sel: string) => w.getComputedStyle(w.document.querySelector(sel)!).visibility;

  test("without the extension it changes nothing", async () => {
    win = load(true);
    const ref = load(false);
    await tick();
    expect(html(win)).toBe(html(ref));
    await ref.happyDOM.close();
  });

  test("with the extension the copy is in the HTML the extension reads, and the screen is unchanged", async () => {
    win = load(true);
    win.document.documentElement.classList.add("readwise-extension-active");
    await tick();
    const out = html(win);
    expect(out).toContain('<template id="__cc_read"><article><h1>Q3 Report</h1><h2>Funnel friction in the third quarter</h2>');
    expect(out).toContain("<p>Most of the revenue that goes missing leaves between the intro and the first paid call.</p>");
    // Readwise honours only inline visibility, so the page itself is hidden there…
    for (const el of Array.from(win.document.body.children)) {
      if (el.id === "__cc_read") continue;
      expect(el.getAttribute("style")).toContain("visibility: hidden");
    }
    // …and drawn on screen as before.
    expect(shown(win, "main")).toBe("visible");
    expect(shown(win, "aside")).toBe("visible");
    expect(shown(win, ".gone")).toBe("hidden");
    // The page reads its own inline visibility, never ours.
    expect((win.document.querySelector("main") as unknown as HTMLElement).style.visibility).toBe("");
  });

  test("taking the class away restores the page byte for byte", async () => {
    win = load(true);
    const before = html(win);
    win.document.documentElement.classList.add("readwise-extension-active");
    await tick();
    win.document.documentElement.classList.remove("readwise-extension-active");
    await tick();
    expect(html(win)).toBe(before);
  });

  test("the page's own changes while it is on show on screen and outlast it", async () => {
    win = load(true);
    const ref = load(false);
    win.document.documentElement.classList.add("readwise-extension-active");
    await tick();
    const act = (w: Window) => {
      (w.document.querySelector("main") as unknown as HTMLElement).style.visibility = "hidden";
      w.document.querySelector("aside")!.classList.add("gone");
    };
    act(win);
    act(ref);
    await tick();
    expect(shown(win, "main")).toBe("hidden");
    expect(shown(win, "aside")).toBe("hidden");
    expect((win.document.querySelector("main") as unknown as HTMLElement).style.visibility).toBe("hidden");
    win.document.documentElement.classList.remove("readwise-extension-active");
    await tick();
    expect(html(win)).toBe(html(ref));
    await ref.happyDOM.close();
  });
});
