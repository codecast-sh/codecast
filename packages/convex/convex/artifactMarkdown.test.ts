import { describe, expect, test } from "bun:test";
import { mdDocumentHtml, renderMarkdownBody, renderMarkdownDocument, restyleMarkdownDocument, slugify } from "./artifactMarkdown";

describe("artifactMarkdown", () => {
  test("headings get stable GitHub-style ids with a self link", async () => {
    const html = await renderMarkdownBody("# Hello, World!\n\n## Hello, World!\n\n### Ünïcode & <tags>");
    expect(html).toContain('<h1 id="hello-world">');
    expect(html).toContain('<h2 id="hello-world-1">');
    expect(html).toContain('<h3 id="ünïcode">');
    expect(html).toContain('<a class="anchor" href="#hello-world"');
  });

  test("slugify is unique per render and never empty", () => {
    const seen = new Map<string, number>();
    expect(slugify("!!!", seen)).toBe("section");
    expect(slugify("!!!", seen)).toBe("section-1");
  });

  test("fenced code is highlighted server-side and labelled with its language", async () => {
    const html = await renderMarkdownBody("```ts\nconst x: number = 1;\n```");
    expect(html).toContain('<pre data-lang="ts"><code class="language-ts">');
    expect(html).toContain('class="hljs-keyword">const</span>');
  });

  test("unknown languages fall back to escaped text, and html in code never leaks", async () => {
    const html = await renderMarkdownBody("```nope-lang\n<script>alert(1)</script>\n```");
    expect(html).toContain('<pre data-lang="nope-lang">');
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert");
  });

  test("tables are wrapped for horizontal scroll and keep alignment", async () => {
    const html = await renderMarkdownBody("| a | b |\n|:--|--:|\n| 1 | 2 |");
    expect(html).toContain('<div class="tbl"><table><thead>');
    expect(html).toContain('<th style="text-align:left">a</th>');
    expect(html).toContain('<td style="text-align:right">2</td>');
  });

  test("a column holding sentences is marked so it keeps a readable width", async () => {
    const html = await renderMarkdownBody("| arm | what it is | p |\n|--|--|--|\n| c | reference: agent review with tools and more | 0.88 |\n| b | short | 0.82 |");
    expect(html).toContain('<th class="prose">what it is</th>');
    expect(html).toContain('<td class="prose">short</td>');
    expect(html).toContain("<td>0.88</td>");
    expect(html).toContain("<th>arm</th>");
  });

  test("the document shell carries the theme, the title, and the copy script", async () => {
    const html = await renderMarkdownDocument("# T", "A <title>");
    expect(html).toContain("<title>A &lt;title&gt;</title>");
    expect(html).toContain('<main class="md">');
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain("fonts.googleapis.com/css2?family=Instrument+Sans");
    expect(html).toContain('querySelectorAll(".md pre")');
  });

  test("code blocks wrap by default and carry a wrap toggle", async () => {
    const html = await renderMarkdownDocument("```\nx\n```", "t");
    expect(html).toContain("white-space: pre-wrap");
    expect(html).toContain(".md pre.nowrap code { white-space: pre;");
    expect(html).toContain('w.className="wrap"');
    expect(html).toContain('pre.classList.toggle("nowrap")');
    // An unlabelled block makes room for the buttons so they never cover its first line.
    expect(html).toContain(".md pre:has(> .tools) { padding-top: 2.3em; }");
  });

  test("the theme is chosen in <head>, before the first paint, and the page carries its toggle", async () => {
    const html = await renderMarkdownDocument("# T", "t");
    expect(html.indexOf('setAttribute("data-theme"')).toBeLessThan(html.indexOf("</head>"));
    expect(html).toContain(":root[data-theme=dark]");
    expect(html).toContain('class="md-theme"');
    expect(html).toContain('"codecast:theme"');
  });

  test("a stored page is served in the current shell, with its body untouched", () => {
    const body = '<h1 id="x">Old</h1>\n<p>kept</p>\n';
    const old = `<!doctype html><html><head><style>:root{--md-bg:#fbfaf8}</style></head><body>\n<main class="md">\n${body}\n</main>\n<script>old</script></body></html>`;
    const restyled = restyleMarkdownDocument(old, "New title");
    expect(restyled).toBe(mdDocumentHtml({ title: "New title", bodyHtml: body }));
    expect(restyled).not.toContain("#fbfaf8");
  });

  test("a document that is not in the stored shape is served as it is", () => {
    const other = "<html><body><main>raw</main></body></html>";
    expect(restyleMarkdownDocument(other, "t")).toBe(other);
  });
});
