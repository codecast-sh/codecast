import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { buildHead, stripShellMeta, withHead } from "../seoHead";
import { DEFAULT_TITLE, SITE_URL, seoFor } from "../seoRoutes";

const SHELL = readFileSync(join(import.meta.dirname, "../../index.html"), "utf-8");

describe("seoHead", () => {
  test("stripping the shell leaves none of the homepage's title, description, og or twitter tags", () => {
    const bare = stripShellMeta(SHELL);
    expect(bare).not.toContain("<title>");
    expect(bare).not.toMatch(/<meta (name="description"|property="og:|name="twitter:)/);
  });

  test("a marketing page's head canonicalizes to its bare path and carries its article data", () => {
    const entry = seoFor("/pricing")!;
    const html = withHead(SHELL, buildHead(entry, SITE_URL));
    expect(html).toContain(`<title>${entry.title.replace(/&/g, "&amp;")}</title>`);
    expect(html).toContain('<link rel="canonical" href="https://codecast.sh/pricing" />');
    expect(html).not.toContain(DEFAULT_TITLE);
    expect(buildHead(seoFor("/")!, SITE_URL)).toContain('"@type":"SoftwareApplication"');
  });

  test("an explicit url replaces the path as the canonical", () => {
    const head = buildHead({ path: "/r/o/n/blob/main", url: `${SITE_URL}/r/o/n/blob/main?path=a`, title: "t", description: "d" }, SITE_URL);
    expect(head).toContain('<link rel="canonical" href="https://codecast.sh/r/o/n/blob/main?path=a" />');
  });
});
