// What a project's mark draws for each kind of stored icon, and that anything
// unparseable draws today's diamond. The surfaces that show a project (the
// card's chip, its session pill, the group header) all draw ProjectMark, so
// they are checked through it: ModernProjectChip and SessionWorkProject are
// rendered with a sig carrying each kind.

import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

const real = { ...(await import("../../../hooks/useStorageImageUrl")) };
let resolved: string | null | undefined = "https://files.test/api/storage/abc123def456";
mock.module("../../../hooks/useStorageImageUrl", () => ({ ...real, useStorageImageUrl: () => resolved }));

const { ProjectMark } = await import("../ProjectMark");
const { SessionWorkProject } = await import("../SessionWorkProject");
const { ModernProjectChip } = await import("../../inbox/ModernCardParts");
const { WORK_PROJECT_SEP } = await import("../../../lib/workProjectSig");

const html = (el: React.ReactElement) => renderToStaticMarkup(el);
const sig = (...parts: string[]) => parts.join(WORK_PROJECT_SEP);

describe("ProjectMark", () => {
  test("no icon is the colored diamond", () => {
    const out = html(<ProjectMark color="orange" title="Codecast" />);
    expect(out).toContain('data-project-icon="default"');
    expect(out).toContain("rotate-45");
    expect(out).toContain("bg-sol-orange");
  });

  test("a glyph is drawn in the project's color", () => {
    const out = html(<ProjectMark icon="glyph:flame" color="orange" title="Codecast" />);
    expect(out).toContain('data-project-icon="glyph"');
    expect(out).toContain("text-sol-orange");
    expect(out).toContain("<svg");
    expect(out).not.toContain("rotate-45");
  });

  test("an emoji is drawn as the emoji", () => {
    const out = html(<ProjectMark icon="emoji:🚀" title="Codecast" />);
    expect(out).toContain('data-project-icon="emoji"');
    expect(out).toContain("🚀");
    expect(out).toContain("overflow-hidden");
  });

  test("a stored run of symbols is not an emoji and draws the diamond", () => {
    for (const icon of [`emoji:${"→".repeat(16)}`, `emoji:${"🚀".repeat(8)}`]) {
      const out = html(<ProjectMark icon={icon} color="orange" title="Codecast" />);
      expect(out).toContain('data-project-icon="default"');
      expect(out).not.toContain("→");
    }
  });

  test("an uploaded image is an <img> of its resolved address, and the diamond while it resolves or when it is gone", () => {
    resolved = "https://files.test/api/storage/abc123def456";
    const out = html(<ProjectMark icon="img:abc123def456" color="cyan" title="Codecast" />);
    expect(out).toContain('<img src="https://files.test/api/storage/abc123def456"');
    expect(out).toContain('data-project-icon="image"');
    for (const pending of [undefined, null]) {
      resolved = pending;
      expect(html(<ProjectMark icon="img:abc123def456" color="cyan" title="Codecast" />)).toContain('data-project-icon="default"');
    }
    resolved = "https://files.test/api/storage/abc123def456";
  });

  test("a value that is not an icon draws the diamond and never reaches the page as markup", () => {
    for (const icon of ["rocket", "glyph:nope", "emoji:abc", "svg:<svg onload=alert(1)>", "img:<script>", "<img src=x onerror=alert(1)>"]) {
      const out = html(<ProjectMark icon={icon} color="cyan" title="Codecast" />);
      expect(out).toContain('data-project-icon="default"');
      expect(out).not.toContain("onload");
      expect(out).not.toContain("onerror");
      expect(out).not.toContain("<script");
    }
  });
});

describe("the surfaces that show a project", () => {
  test("a card's project pill wears the icon in its sig, and the diamond when the sig has none", () => {
    expect(html(<SessionWorkProject sig={sig("p1", "cyan", "Codecast", "emoji:🚀")} />)).toContain("🚀");
    const plain = html(<SessionWorkProject sig={sig("p1", "cyan", "Codecast", "")} />);
    expect(plain).toContain('data-project-icon="default"');
    // A sig an older build wrote, three parts, still draws.
    expect(html(<SessionWorkProject sig={sig("p1", "cyan", "Codecast")} />)).toContain('data-project-icon="default"');
  });

  test("the chip on session and decision cards wears the icon in its sig", () => {
    const wear = (icon: string) => html(<ModernProjectChip project="unknown" label={null} workProject={sig("p1", "violet", "Codecast", icon)} />);
    expect(wear("glyph:star")).toContain('data-project-icon="glyph"');
    expect(wear("emoji:🔥")).toContain("🔥");
    expect(wear("img:abc123def456")).toContain("<img ");
    expect(wear("")).toContain('data-project-icon="default"');
    expect(wear("junk")).toContain('data-project-icon="default"');
  });
});
