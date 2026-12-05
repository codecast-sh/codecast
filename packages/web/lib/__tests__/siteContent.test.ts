import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ALL_POSTS, POSTS } from "../../app/(marketing)/blog/posts";
import { ALL_GUIDES } from "../../app/(marketing)/documentation/guides/guides";
import { CHAPTERS } from "../../app/(marketing)/blog/field-manual/chapters";
import { isLive } from "../../app/(marketing)/content/meta";

/**
 * The public site's markdown sections. A page is a registry row plus
 * <content>/<slug>.md, with figures in <figures>/<slug>.tsx; the section's
 * loader finds bodies and figures by file name, so the only thing that can
 * drift is a row without a file, a file without a row, a figure fence naming
 * an export that does not exist, or an image that is not in public/. Each of
 * those ships as a blank page, a missing figure or a broken image.
 */
const WEB = join(import.meta.dir, "..", "..");
const MARKETING = join(WEB, "app", "(marketing)");

const SECTIONS = [
  { name: "blog", content: "blog/content", figures: "blog/figures", slugs: ALL_POSTS.map((p) => p.slug).filter((s) => s !== "field-manual") },
  { name: "guides", content: "documentation/guides/content", figures: "documentation/guides/figures", slugs: ALL_GUIDES.map((g) => g.slug) },
  { name: "field manual", content: "blog/field-manual/content", figures: null, slugs: CHAPTERS.map((c) => c.slug) },
];

function mdFiles(dir: string): string[] {
  return readdirSync(join(MARKETING, dir)).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));
}

describe("site content", () => {
  for (const section of SECTIONS) {
    test(`${section.name}: every row has a body and every body has a row`, () => {
      const files = new Set(mdFiles(section.content));
      for (const slug of section.slugs) expect(files.has(slug), `${section.name} ${slug} has no ${section.content}/${slug}.md`).toBe(true);
      const rows = new Set(section.slugs);
      for (const file of files) expect(rows.has(file), `${section.content}/${file}.md has no registry row`).toBe(true);
    });

    test(`${section.name}: figures and images resolve`, () => {
      for (const slug of section.slugs) {
        const path = join(MARKETING, section.content, `${slug}.md`);
        if (!existsSync(path)) continue;
        const md = readFileSync(path, "utf-8");
        for (const m of md.matchAll(/```figure[^\n]*\n([^\n]+)/g)) {
          const name = m[1].trim();
          const file = section.figures && join(MARKETING, section.figures, `${slug}.tsx`);
          const src = file && existsSync(file) ? readFileSync(file, "utf-8") : "";
          const exported = new RegExp(`export (function|const) ${name}\\b|export \\{[^}]*\\b${name}\\b`).test(src);
          expect(exported, `${slug}.md places figure ${name}, which ${section.figures ?? "this section"}/${slug}.tsx does not export`).toBe(true);
        }
        for (const m of md.matchAll(/!\[[^\]]*\]\((\/[^)\s#]+)/g)) {
          expect(existsSync(join(WEB, "public", m[1])), `${slug}.md shows ${m[1]}, which is not in public/`).toBe(true);
        }
      }
    });
  }

  test("drafts and future posts stay out of the live list", () => {
    expect(isLive({ draft: true }, "2000-01-01")).toBe(false);
    expect(isLive({}, "2999-01-01")).toBe(false);
    expect(isLive({}, "2000-01-01")).toBe(true);
    for (const p of POSTS) expect(isLive(p, p.date)).toBe(true);
  });
});
