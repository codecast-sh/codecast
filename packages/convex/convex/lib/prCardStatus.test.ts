import { describe, expect, test } from "bun:test";
import { OTHERS_MAX, cardStatus, sameCardStatus } from "./prCardStatus";
import { withoutWatched } from "./shareHiddenFields";
import { conversationForAccess } from "../conversations";

const pr = (n: number, over: Record<string, any> = {}): any => ({
  _id: `pr_${n}`, repository: "codecast-sh/codecast", number: n, title: `Change ${n}`, state: "open", created_at: n, updated_at: n * 10, shepherd_state: "review_pending", ...over,
});

describe("cardStatus", () => {
  test("the newest open pull request is the card's own, as ever, and the other open ones follow it, the last opened first", () => {
    const status = cardStatus([pr(1), pr(3), pr(2)], 5)!;
    expect(status).toMatchObject({ pr_id: "pr_3", number: 3, state: "review_pending", at: 5 });
    expect(status.others?.map((o) => o.number)).toEqual([2, 1]);
    expect(status.others![0]).toEqual({ pr_id: "pr_2", repository: "codecast-sh/codecast", number: 2, title: "Change 2", state: "review_pending" });
  });

  test("the others keep the order they were opened in: a check run on one of them moves nothing", () => {
    const quiet = cardStatus([pr(1), pr(3), pr(2)], 5)!;
    const busy = cardStatus([pr(1, { updated_at: 500 }), pr(3), pr(2, { updated_at: 400 })], 6)!;
    // The newest open by update is the card's own, as ever; the rest do not change places.
    expect(quiet.others?.map((o) => o.number)).toEqual([2, 1]);
    expect(busy).toMatchObject({ number: 1 });
    expect(busy.others?.map((o) => o.number)).toEqual([3, 2]);
    const rows = [pr(1), pr(2), pr(3), pr(4)];
    const before = cardStatus(rows, 5)!;
    const after = cardStatus(rows.map((r) => (r.number === 2 ? { ...r, updated_at: 5 } : r)), 6)!;
    expect(sameCardStatus(before, after)).toBe(true);
  });

  test("one pull request has no others, and the field is left out so the row stays light", () => {
    const status = cardStatus([pr(1)], 5)!;
    expect(status).not.toHaveProperty("others");
  });

  test("a merged or closed pull request is never one of the others, and an open one still outranks it", () => {
    const status = cardStatus([pr(9, { state: "merged", shepherd_state: "merged", updated_at: 999 }), pr(1), pr(2, { state: "closed" })], 5)!;
    expect(status.number).toBe(1);
    expect(status).not.toHaveProperty("others");
    expect(cardStatus([pr(9, { state: "merged", shepherd_state: "merged" })], 5)!.number).toBe(9);
  });

  test("no pull request is no status", () => {
    expect(cardStatus([], 5)).toBeNull();
  });

  test("at most twenty others", () => {
    const prs = Array.from({ length: 40 }, (_, i) => pr(i + 1));
    const status = cardStatus(prs, 5)!;
    expect(status.number).toBe(40);
    expect(status.others).toHaveLength(OTHERS_MAX);
    expect(status.others![0].number).toBe(39);
    expect(status.others![OTHERS_MAX - 1].number).toBe(20);
    // The primary is the newest update, so the last opened comes next whatever the update order.
    expect(cardStatus(prs.map((p) => (p.number === 1 ? { ...p, updated_at: 9999 } : p)), 5)!.others![0].number).toBe(40);
  });
});

describe("sameCardStatus", () => {
  const base = () => cardStatus([pr(1), pr(2), pr(3)], 5)!;
  test("only what the card shows is a change: the time alone is not", () => {
    expect(sameCardStatus(base(), { ...base(), at: 99 })).toBe(true);
    expect(sameCardStatus(undefined, base())).toBe(false);
  });
  test("an other that changed state, title or went away is a change", () => {
    const prs = [pr(1), pr(2), pr(3)];
    expect(sameCardStatus(base(), cardStatus([pr(1), pr(2, { shepherd_state: "ci_red" }), pr(3)], 6)!)).toBe(false);
    expect(sameCardStatus(base(), cardStatus([pr(1), pr(2, { title: "Renamed" }), pr(3)], 6)!)).toBe(false);
    expect(sameCardStatus(base(), cardStatus([pr(1), pr(2, { state: "merged" }), pr(3)], 6)!)).toBe(false);
    expect(sameCardStatus(base(), cardStatus(prs.slice(1), 6)!)).toBe(false);
  });
});

describe("the card for a viewer who does not read the session's content", () => {
  const app = (n: number) => ({ pr_id: `p${n}` as any, repository: "acme/web", number: n, title: `App ${n}`, state: "open" });
  const watched = (n: number) => ({ ...app(n), pr_id: `w${n}` as any, repository: "ada/private", watch: { looked_at: 1 } });

  test("leaves out what the owner's own machine watches, and the next one leads", () => {
    expect(withoutWatched({ ...watched(1), at: 5, others: [watched(2), app(3), app(4)] })).toEqual({ ...app(3), at: 5, others: [app(4)] });
    expect(withoutWatched({ ...app(3), at: 5, others: [watched(2)] })).toEqual({ ...app(3), at: 5 });
    expect(withoutWatched({ ...watched(1), at: 5, others: [watched(2)] })).toBeUndefined();
  });

  test("a share link and a summary get that card, the people who read the session get the whole one", () => {
    const conversation = { _id: "c", title: "t", pr_status: { ...watched(1), at: 5, others: [app(3)] } };
    for (const access of ["shared", "summary"] as const) expect(JSON.stringify(conversationForAccess(conversation, access))).not.toContain("ada/private");
    for (const access of ["owner", "team"] as const) expect(conversationForAccess(conversation, access).pr_status).toEqual(conversation.pr_status);
  });
});
