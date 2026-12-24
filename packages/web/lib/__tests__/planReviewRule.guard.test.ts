import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// One rule says when a plan's document is read only and draws the round an agent waits on: planUnderRevision, in the shared
// contract. The server's shownRound, the plan page and the docs page of the same document all read it, so the text on one
// never differs from the text on another (convex/lib/planReview, app/plans/[id], app/docs/[id]).
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the plan page and the docs page make the document read only by the one rule", () => {
  for (const page of ["../../app/plans/[id]/page.tsx", "../../app/docs/[id]/page.tsx"]) {
    const src = read(page);
    expect(src).toContain("planUnderRevision(");
    expect(src).toMatch(/editable=\{!/);
  }
});

test("the docs page draws the round's text while the plan is under revision, never the list row's", () => {
  const src = read("../../app/docs/[id]/page.tsx");
  expect(src).toMatch(/underRevision \? \(planReview\.roundText \?\? detail\?\.content/);
});

// A plan under review is answered from its bar, on the plan page and on the docs page of the same document alike: with no
// bar the generic document bar shows, and it would send the waiting notes to a session as an ordinary message (no round, no hash).
test("the docs page of a plan under review shows the plan page's review bar, over the same notes", () => {
  for (const page of ["../../app/plans/[id]/page.tsx", "../../app/docs/[id]/page.tsx"]) {
    const src = read(page);
    expect(src).toMatch(/reviewBar=\{[^\n]*<PlanReviewBar [^\n]*reviewKey=\{`doc:\$\{[^}]*\}`\}[^\n]*shownHash=/);
  }
});

test("the server's own read of the rule is the shared one", () => {
  expect(read("../../../convex/convex/lib/planReview.ts")).toContain("planUnderRevision(await planLook(");
});
