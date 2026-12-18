// Re-explain's row on a decision card: a card the store holds gets the
// buttons, the viewer's own rewrite is marked with Original beside it, a
// request in flight reads as rewriting, and a card the store does not hold
// (a fixture, as the marketing hero draws) gets no row at all.

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { mockInboxStore } from "../../__tests__/mockInboxStore";
import type { SessionDecisionItem } from "../../../store/inboxStore";

const card = (over: Partial<SessionDecisionItem> = {}): SessionDecisionItem =>
  ({ _id: "dec1", conversation_id: "c1", question: "Ship it?", context_md: "The asker's words.", options: [{ label: "Ship" }], status: "pending", created_at: 1, ...over }) as SessionDecisionItem;

let held: Record<string, SessionDecisionItem> = {};
let details: Record<string, any> = {};
mockInboxStore(() => ({ sessionDecisions: held, decisionDetails: details }));
const { DecisionReexplain } = await import("../DecisionReexplain");
const { DecisionBody } = await import("../DecisionSections");
const draw = (row: SessionDecisionItem) => renderToStaticMarkup(<div className="decision-card"><DecisionReexplain decision={row} /></div>);

describe("Re-explain row", () => {
  test("a card the store does not hold draws nothing", () => {
    held = {};
    details = {};
    expect(draw(card())).toBe('<div class="decision-card"></div>');
  });

  test("an open card offers the four ways, unmarked", () => {
    const row = card();
    held = { dec1: row };
    const html = draw(row);
    for (const label of ["Re-explain", "Simpler", "Give me an example", "What happens if I say no?"]) expect(html).toContain(`>${label}</button>`);
    expect(html).not.toContain("Rewritten for you");
    expect(html).not.toContain("Original");
  });

  test("the viewer's own rewrite is marked, with Original beside it", () => {
    const row = card({ reexplain: { client_id: "r1", style: "simpler", status: "done", at: 1, text: "Plain words." } });
    held = { dec1: row };
    const html = draw(row);
    expect(html).toContain("Rewritten for you by AI");
    expect(html).toContain(">Original</button>");
  });

  test("a request in flight reads as rewriting, and Original's mark hides the rewrite", () => {
    const asking = card({ reexplain_req: "r2" });
    held = { dec1: asking };
    expect(draw(asking)).toContain("Rewriting the explanation for you");
    const off = card({ reexplain: { client_id: "r1", style: "again", status: "done", at: 1, text: "Plain." }, reexplain_off: "r1" });
    held = { dec1: off };
    expect(draw(off)).not.toContain("Rewritten for you");
  });

  test("a rewrite the asker's edit cleared gives the buttons back to the window that asked", () => {
    const row = card({ reexplain: { client_id: "r4", style: "again", status: "cleared", at: 1 }, reexplain_req: "r4" });
    held = { dec1: row };
    const html = draw(row);
    expect(html).not.toContain("Rewriting the explanation for you");
    expect(html).not.toContain("Rewritten for you");
    expect(html).toContain(">Re-explain</button>");
  });

  test("a card held only as an opened detail reads this window's marks from the detail", () => {
    held = {};
    const row = card();
    details = { dec1: { _id: "dec1", decision: row, reexplain_req: "r3" } };
    expect(draw(row)).toContain("Rewriting the explanation for you");
    const done = card({ reexplain: { client_id: "r3", style: "again", status: "done", at: 1, text: "Plain." } });
    details = { dec1: { _id: "dec1", decision: done, reexplain_req: "r3", reexplain_off: "r3" } };
    expect(draw(done)).not.toContain("Rewritten for you");
    details = {};
  });

  test("the opened decision (its page, and the List view's reader) carries the same row, with the rewrite in place of the asker's words", () => {
    const detail = { doc: null, ladder: [], asked_users: [] } as any;
    const row = card({ reexplain: { client_id: "r1", style: "simpler", status: "done", at: 1, text: "Plain words." } });
    held = { dec1: row };
    const html = renderToStaticMarkup(<DecisionBody decision={row} detail={detail} />);
    expect(html).toContain("Plain words.");
    expect(html).not.toContain("The asker&#x27;s words.");
    expect(html).toContain("Rewritten for you by AI");
    expect(html).toContain(">Simpler</button>");
    const answered = card({ status: "answered", reexplain: row.reexplain });
    held = { dec1: answered };
    const settled = renderToStaticMarkup(<DecisionBody decision={answered} detail={detail} />);
    expect(settled).toContain("The asker&#x27;s words.");
    expect(settled).not.toContain(">Re-explain</button>");
    held = {};
  });

  test("a request in flight counts the seconds on the pressed button", () => {
    const asking = card({ reexplain: { client_id: "r9", style: "simpler", status: "pending", at: Date.now() - 4000 } });
    held = { dec1: asking };
    expect(draw(asking)).toMatch(/Rewriting….*data-reexplain-elapsed="true">[45]s</);
  });

  test("a page drawn from a list row its feed no longer updates still shows the rewrite the opened detail carries", () => {
    const stale = card({ reexplain: { client_id: "r1", style: "again", status: "pending", at: Date.now() - 1000 } });
    const landed = card({ reexplain: { client_id: "r1", style: "again", status: "done", at: Date.now() - 1000, text: "Plain words." } });
    held = { dec1: stale };
    details = { dec1: { _id: "dec1", decision: landed } };
    const detail = { doc: null, ladder: [], asked_users: [] } as any;
    const html = renderToStaticMarkup(<DecisionBody decision={stale} detail={detail} />);
    expect(html).toContain("Plain words.");
    expect(html).toContain("Rewritten for you by AI");
    expect(html).not.toContain("Rewriting…");
    held = {};
    details = {};
  });

  test("a rewrite the opened detail says was retired stays gone, though a stale list row still holds it", () => {
    const stale = card({ reexplain: { client_id: "r1", style: "again", status: "done", at: Date.now() - 1000, text: "Old rewrite." } });
    const retired = card({ reexplain: { client_id: "r1", style: "again", status: "cleared", at: Date.now() - 1000 } });
    held = { dec1: stale };
    details = { dec1: { _id: "dec1", decision: retired } };
    const detail = { doc: null, ladder: [], asked_users: [] } as any;
    const html = renderToStaticMarkup(<DecisionBody decision={stale} detail={detail} />);
    expect(html).not.toContain("Old rewrite.");
    expect(html).not.toContain("Rewritten for you by AI");
    held = {};
    details = {};
  });
});
