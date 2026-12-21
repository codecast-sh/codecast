import { describe, expect, test } from "bun:test";
import { brandArtifactHtml } from "./artifactPages";
import { PAGE_READING_SCRIPT } from "./lib/pageReading";

// The script itself runs in a DOM in packages/web/lib/__tests__/pageReading.dom.test.ts,
// where jsdom is a dependency.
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

  test("the script parses and closes its own tag only once", () => {
    const body = PAGE_READING_SCRIPT.slice("<script>".length, -"</script>".length);
    expect(() => new Function(body)).not.toThrow();
    expect(body).not.toContain("</script");
  });
});
