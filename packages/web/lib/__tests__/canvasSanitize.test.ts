// Regression: DOMPurify's default allowlist rejects SVG <use>, which silently
// blanked every canvas that deduplicates geometry through <defs> + <use>
// (e.g. a logo stamped five times). The policy re-allows <use> but only for
// same-document references — an external href is how <use> becomes dangerous.
// The egress tests pin the second invariant: a canvas synced to teammates must
// not phone home (no remote images, no CSS url() fetches, no @import).

import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";

const g = globalThis as Record<string, unknown>;
const hadWindow = "window" in g;

beforeAll(() => {
  // jsdom, not happy-dom: DOMPurify silently mis-sanitizes on happy-dom's DOM
  // (kept <script>, dropped <b>) while still reporting isSupported.
  g.window = new JSDOM("").window;
  // trustedImageOrigins reads this lazily at first use — set before the first
  // sanitize call so the Convex storage origin counts as trusted, like in the app.
  process.env.VITE_CONVEX_URL = "https://convex.test.example";
});

afterAll(() => {
  // Bun runs all test files in one process — don't leak a window global into
  // test files that branch on typeof window.
  if (!hadWindow) delete g.window;
});

async function sanitize(html: string): Promise<string> {
  // canvasSanitize binds DOMPurify to window lazily, at first sanitize call.
  const { sanitizeCanvasHtml } = await import("../canvasSanitize");
  return sanitizeCanvasHtml(html);
}

describe("sanitizeCanvasHtml", () => {
  test("keeps <use> with a same-document href", async () => {
    const out = await sanitize(
      '<svg viewBox="0 0 10 10"><defs><path id="p" d="M0 0h10"/></defs><use href="#p" fill="red"/></svg>',
    );
    expect(out).toContain("<use");
    expect(out).toContain('href="#p"');
    expect(out).toContain("<defs>");
  });

  test("strips <use> that references an external URL", async () => {
    const out = await sanitize('<svg><use href="https://evil.example/sprite.svg#x"/></svg>');
    expect(out).not.toContain("<use");
  });

  test("strips <use> with an xlink:href external reference", async () => {
    const out = await sanitize(
      '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="//evil.example/s.svg#x"/></svg>',
    );
    expect(out).not.toContain("<use");
  });

  test("still strips scripts and event handlers", async () => {
    const out = await sanitize('<div onclick="x()"><script>bad()</script><b>ok</b></div>');
    expect(out).not.toContain("script");
    expect(out).not.toContain("onclick");
    expect(out).toContain("<b>ok</b>");
  });

  test("forces links to open in a new tab", async () => {
    const out = await sanitize('<a href="https://example.com">x</a>');
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noopener noreferrer"');
  });

  // No network egress: a canvas synced to teammates must not phone home.

  test("removes remote images, keeps data: images", async () => {
    const out = await sanitize(
      '<img src="https://evil.example/pixel.png"><img src="data:image/png;base64,iVBOR" alt="ok">',
    );
    expect(out).not.toContain("evil.example");
    expect(out).toContain('src="data:image/png');
  });

  test("neutralizes remote url() in style attributes, keeps local and data:", async () => {
    const out = await sanitize(
      '<div style="background:url(https://evil.example/x.png);color:red">a</div>' +
        "<div style=\"background:url(data:image/gif;base64,R0l);mask:url(#m)\">b</div>",
    );
    expect(out).not.toContain("evil.example");
    expect(out).toContain("color:red");
    expect(out).toContain("url(data:image/gif");
    expect(out).toContain("url(#m)");
  });

  test("neutralizes remote url() and @import inside <style> blocks", async () => {
    const out = await sanitize(
      "<style>@import url(https://evil.example/a.css); .x{background:url('https://evil.example/b.png')} .y{clip-path:url(#c)}</style><div class=x>t</div>",
    );
    expect(out).not.toContain("evil.example");
    expect(out).not.toContain("@import");
    expect(out).toContain("url(#c)");
  });

  test("scrubs remote references from svg mask/filter attributes", async () => {
    const out = await sanitize(
      '<svg><rect mask="url(https://evil.example/m.svg#m)" filter="url(#f)" width="5" height="5"/></svg>',
    );
    expect(out).not.toContain("evil.example");
    expect(out).toContain('filter="url(#f)"');
  });

  test("keeps a leading top-level <style> block (FORCE_BODY)", async () => {
    const out = await sanitize('<style>.x{color:red}</style><div class="x">t</div>');
    expect(out).toContain(".x{color:red}");
  });

  test("removes remote svg <image>, keeps data: <image>", async () => {
    const out = await sanitize(
      '<svg><image href="https://evil.example/x.png"/><image href="data:image/png;base64,iVBOR"/></svg>',
    );
    expect(out).not.toContain("evil.example");
    expect(out).toContain('href="data:image/png');
  });

  // Trusted-origin carve-out: images on our own Convex storage origin (where
  // `cast image` uploads and pasted transcript images live) are not egress —
  // the GET reaches only our infrastructure. Everything else stays stripped.

  test("keeps <img> on the Convex storage origin", async () => {
    const out = await sanitize(
      '<img src="https://convex.test.example/api/storage/abc-123" alt="shot">',
    );
    expect(out).toContain('src="https://convex.test.example/api/storage/abc-123"');
  });

  test("keeps svg <image> on the Convex storage origin", async () => {
    const out = await sanitize(
      '<svg><image href="https://convex.test.example/api/storage/abc-123"/></svg>',
    );
    expect(out).toContain("convex.test.example");
  });

  test("still strips a lookalike host and relative srcs", async () => {
    const out = await sanitize(
      '<img src="https://convex.test.example.evil.com/x.png"><img src="/api/storage/abc"><img src="shot.png">',
    );
    expect(out).not.toContain("<img");
  });

  test("removes media, poster, legacy background, escaped CSS and SVG egress", async () => {
    const out = await sanitize(String.raw`<video src="https://evil.example/video" poster="https://evil.example/poster"><source src="https://evil.example/source"></video><audio src="https://evil.example/audio"></audio><table background="https://evil.example/background"></table><div style="--x:u\72l(https://evil.example/css);background:var(--x);color:red"></div><svg><feImage href="https://evil.example/filter" /></svg>`);
    expect(out).not.toContain("evil.example");
    expect(out).toContain("color:red");
  });
});

test("a diagram keeps its labels and drops every outside address", async () => {
  const { sanitizeDiagramSvg } = await import("../canvasSanitize");
  const out = sanitizeDiagramSvg(
    '<svg id="mermaid-1" xmlns="http://www.w3.org/2000/svg"><style>#mermaid-1 .node{fill:red;background:url(https://out.example/a)}</style>' +
    '<g class="node"><foreignObject width="80" height="20"><div xmlns="http://www.w3.org/1999/xhtml"><span class="nodeLabel">Start<img src="https://out.example/b.png"></span></div></foreignObject></g>' +
    '<image href="https://out.example/c.png"></image><path marker-end="url(#arrow)" d="M0 0L9 9"></path></svg>',
  );
  expect(out).not.toContain("out.example");
  expect(out).toContain("Start");
  expect(out.toLowerCase()).toContain("<foreignobject");
  expect(out).toContain("fill:red");
  expect(out).toContain("url(#arrow)");
});

test("normalizes DOM-created SVG namespace hrefs before links are mounted", async () => {
  const { sanitizeCanvasElement } = await import("../canvasSanitize");
  const doc = window.document.implementation.createHTMLDocument("");
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const href of ["https://example.com/chart", "javascript:window.__executed=1"]) {
    const anchor = doc.createElementNS("http://www.w3.org/2000/svg", "a");
    anchor.setAttributeNS("http://www.w3.org/1999/xlink", "href", href);
    svg.append(anchor);
  }
  sanitizeCanvasElement(svg);
  expect(svg.children[0].getAttribute("href")).toBe("https://example.com/chart");
  expect(svg.children[0].getAttributeNS("http://www.w3.org/1999/xlink", "href")).toBeNull();
  expect(svg.children[1].hasAttribute("href")).toBe(false);
});

test("page and diagram settings stay local to their calls", async () => {
  const { sanitizeCanvasHtml, sanitizeDiagramSvg, sanitizePageHtml } = await import("../canvasSanitize");
  const html = '<dk-msg note="x">a</dk-msg><svg><foreignObject><b>b</b></foreignObject></svg>';
  expect(sanitizePageHtml(html)).toContain("dk-msg");
  expect(sanitizeDiagramSvg(html)).toMatch(/foreignObject/i);
  expect(sanitizeCanvasHtml(html)).not.toMatch(/dk-msg|foreignObject/i);
});
