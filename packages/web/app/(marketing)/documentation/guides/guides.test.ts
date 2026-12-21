import { describe, expect, test } from "bun:test";
import { GUIDES, GUIDE_CATEGORIES, guideHref } from "./guides";
import { RELEASES } from "../../changelog/changelogData";
import { allSnippetSlugs } from "@codecast/shared/contracts";

// Every guide that documents a feature people switch on in Agent features
// names its slug, and the guide links there. The invariant is NOT "the slug is
// in SNIPPET_CATALOG": `stable` is a SessionStart hook with a tri-state mode,
// deliberately outside the catalog, and Agent features opens it by that name.
// The rule is: a catalog slug, or the literal "stable".
describe("guide feature invariant", () => {
  test("every feature is a catalog slug or the literal stable", () => {
    const valid = new Set([...allSnippetSlugs(), "stable"]);
    for (const guide of GUIDES) {
      if (guide.feature === undefined) continue;
      expect(valid.has(guide.feature),
        `${guide.slug} names feature "${guide.feature}", which is neither a catalog slug nor "stable"`,
      ).toBe(true);
    }
  });

  test("stable is genuinely outside the catalog, or this test's reason is gone", () => {
    // If stable ever joins SNIPPET_CATALOG, the special case above stops
    // pulling its weight and should be deleted with it.
    expect(allSnippetSlugs()).not.toContain("stable");
  });
});

// A guide's body and figures are checked with every other section's in
// lib/__tests__/siteContent.test.ts. Its category must be one the docs page
// renders, and a changelog card links to guides by href; each drifts in
// silence, as a missing card or a dead link.
describe("guide registry integrity", () => {
  test("every guide has a category the docs page renders", () => {
    for (const guide of GUIDES) {
      expect(GUIDE_CATEGORIES as readonly string[]).toContain(guide.category);
    }
  });

  test("every changelog deep dive link resolves to a registered guide", () => {
    const hrefs = new Set(GUIDES.map((g) => guideHref(g.slug)));
    for (const release of RELEASES) {
      for (const section of release.sections) {
        for (const doc of section.docs ?? []) {
          expect(hrefs.has(doc.href), `${release.id} "${section.title}" links to ${doc.href}`).toBe(true);
        }
      }
    }
  });
});
