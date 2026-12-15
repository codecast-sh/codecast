import { describe, expect, test } from "bun:test";
import { makeFakeDb, schemaIndexes } from "./testDb";
import schema from "./schema";
import { requestCore, restoreCore, settle, originalContext } from "./decisionReexplain";
import { reexplainRequest } from "./lib/decisionReexplainPrompt";
import { reexplainFailure, reexplainPending } from "@codecast/shared/contracts/decisionReexplain";

// Re-explain on a decision card (decisionReexplain.ts): a reader who can see
// the card asks for its explanation in other words; the rewrite lands in
// context_md with the asker's words kept in context_original_md, the question
// and options never move, Original puts the words back, and a rewrite never
// lands over words the asker changed meanwhile.

const HOST = "users_host" as any;
const MATE = "users_mate" as any;
const OUTSIDER = "users_out" as any;
const TEAM = "teams_acme" as any;
const ORIGINAL = "The cart fix touches checkout.ts and the CartSvc retry path (see #412).";

function seed(over: Record<string, any> = {}) {
  const tables: Record<string, any[]> = {
    users: [{ _id: HOST, name: "Ashot" }, { _id: MATE, name: "Samvit" }, { _id: OUTSIDER, name: "Out" }],
    teams: [{ _id: TEAM, name: "Acme" }],
    team_memberships: [
      { _id: "m1", user_id: HOST, team_id: TEAM, role: "admin" },
      { _id: "m2", user_id: MATE, team_id: TEAM, role: "member" },
    ],
    org_roles: [],
    conversations: [
      { _id: "conversations_ask", short_id: "jxask01", session_id: "sess-ask", user_id: HOST, owner_user_id: HOST, team_id: TEAM, is_private: false, team_visibility: "full", title: "Fix the cart", message_count: 4 },
    ],
    session_owners: [{ _id: "so1", conversation_id: "conversations_ask", user_id: HOST, added_by: HOST, added_at: 1 }],
    session_decisions: [{
      _id: "session_decisions_d1", short_id: "sd-9", conversation_id: "conversations_ask", session_id: "sess-ask", user_id: HOST, asked_user_ids: [HOST],
      question: "Ship the cart fix?", context_md: ORIGINAL, options: [{ label: "Ship" }, { label: "Revise" }], blocking: true, status: "pending", created_at: 1, ...over,
    }],
    ip_rate_limits: [],
  };
  const db = makeFakeDb(tables, { indexes: schemaIndexes(schema as any), strictPatch: true });
  const scheduled: Array<{ args: any }> = [];
  const ctx = { db, scheduler: { runAfter: async (_ms: number, _fn: any, args: any) => { scheduled.push({ args }); } } } as any;
  return { ctx, tables, scheduled, card: () => tables.session_decisions[0] };
}

const land = (ctx: any, args: any) => (settle as any)._handler(ctx, args);

describe("asking for the card in other words", () => {
  test("marks the request pending, counts the tap and schedules the rewrite", async () => {
    const { ctx, scheduled, card } = seed();
    expect(await requestCore(ctx, HOST, { decision: "sd-9", style: "simpler", client_id: "r1" })).toEqual({ ok: true });
    expect(card().reexplain).toMatchObject({ client_id: "r1", style: "simpler", status: "pending", user_id: HOST });
    expect(card().reexplain_count).toBe(1);
    expect(scheduled.map((s) => s.args.client_id)).toEqual(["r1", "r1"]);
    // A redriven send is the same request, not a second tap.
    expect(await requestCore(ctx, HOST, { decision: "sd-9", style: "simpler", client_id: "r1" })).toEqual({ ok: true });
    expect(card().reexplain_count).toBe(1);
  });

  test("is refused for someone who cannot see the card, an answered card and an unknown nudge", async () => {
    expect(await requestCore(seed().ctx, OUTSIDER, { decision: "sd-9", style: "again", client_id: "r1" })).toEqual({ error: "This card could not be found" });
    expect(await requestCore(seed({ status: "answered" }).ctx, HOST, { decision: "sd-9", style: "again", client_id: "r1" })).toEqual({ error: "This card is already answered" });
    expect(await requestCore(seed().ctx, HOST, { decision: "sd-9", style: "louder", client_id: "r1" })).toEqual({ error: "Unknown way to explain" });
  });

  test("one rewrite at a time per card", async () => {
    const { ctx } = seed();
    await requestCore(ctx, HOST, { decision: "sd-9", style: "again", client_id: "r1" });
    expect(await requestCore(ctx, HOST, { decision: "sd-9", style: "example", client_id: "r2" })).toEqual({ error: "Already rewriting this card" });
  });
});

describe("a rewrite landing", () => {
  test("replaces only the explanation, keeps the asker's words, and Original puts them back", async () => {
    const { ctx, card } = seed();
    await requestCore(ctx, HOST, { decision: "sd-9", style: "simpler", client_id: "r1" });
    await land(ctx, { id: "session_decisions_d1", client_id: "r1", text: "Plain words.", from: ORIGINAL });
    expect(card()).toMatchObject({ context_md: "Plain words.", context_original_md: ORIGINAL, question: "Ship the cart fix?", options: [{ label: "Ship" }, { label: "Revise" }] });
    expect(card().reexplain.status).toBe("done");
    // A second tap starts from the asker's words again, never from the rewrite.
    await requestCore(ctx, HOST, { decision: "sd-9", style: "example", client_id: "r2" });
    expect(originalContext(card())).toBe(ORIGINAL);
    await land(ctx, { id: "session_decisions_d1", client_id: "r2", text: "For example.", from: ORIGINAL });
    expect(card()).toMatchObject({ context_md: "For example.", context_original_md: ORIGINAL });
    expect(await restoreCore(ctx, HOST, { decision: "sd-9" })).toEqual({ ok: true });
    expect(card().context_md).toBe(ORIGINAL);
    expect(card().context_original_md).toBeUndefined();
  });

  test("a card with no explanation gets one, and Original takes it away again", async () => {
    const { ctx, card } = seed({ context_md: undefined });
    await requestCore(ctx, HOST, { decision: "sd-9", style: "again", client_id: "r1" });
    await land(ctx, { id: "session_decisions_d1", client_id: "r1", text: "What this is about.", from: "" });
    expect(card()).toMatchObject({ context_md: "What this is about.", context_original_md: "" });
    await restoreCore(ctx, HOST, { decision: "sd-9" });
    expect(card().context_md).toBeUndefined();
  });

  test("fails instead of landing over words the asker changed meanwhile, or on a card answered meanwhile", async () => {
    const { ctx, card } = seed();
    await requestCore(ctx, HOST, { decision: "sd-9", style: "again", client_id: "r1" });
    card().context_md = "The asker's new words.";
    await land(ctx, { id: "session_decisions_d1", client_id: "r1", text: "Stale rewrite.", from: ORIGINAL });
    expect(card().context_md).toBe("The asker's new words.");
    expect(card().reexplain).toMatchObject({ status: "failed", error: "The card changed while it was being rewritten" });

    const answered = seed();
    await requestCore(answered.ctx, HOST, { decision: "sd-9", style: "again", client_id: "r1" });
    answered.card().status = "answered";
    await land(answered.ctx, { id: "session_decisions_d1", client_id: "r1", text: "Late.", from: ORIGINAL });
    expect(answered.card().context_md).toBe(ORIGINAL);
  });

  test("a model failure or a timeout marks the request failed; a later settle of an old request does nothing", async () => {
    const { ctx, card } = seed();
    await requestCore(ctx, HOST, { decision: "sd-9", style: "again", client_id: "r1" });
    await land(ctx, { id: "session_decisions_d1", client_id: "r1", error: "Took too long" });
    expect(card().reexplain).toMatchObject({ status: "failed", error: "Took too long" });
    await land(ctx, { id: "session_decisions_d1", client_id: "r1", text: "Too late.", from: ORIGINAL });
    expect(card().context_md).toBe(ORIGINAL);
  });
});

describe("the reader's view of a request", () => {
  test("reads pending from this window's mark until the server settles that request", () => {
    expect(reexplainPending({ reexplain_req: "r1" })).toBe(true);
    expect(reexplainPending({ reexplain_req: "r1", reexplain: { client_id: "r0", style: "again", status: "done", at: 1 } })).toBe(true);
    expect(reexplainPending({ reexplain_req: "r1", reexplain: { client_id: "r1", style: "again", status: "done", at: 1 } })).toBe(false);
    expect(reexplainPending({ reexplain: { client_id: "rX", style: "again", status: "pending", at: 1 } })).toBe(true);
    expect(reexplainFailure({ reexplain_req: "r1", reexplain: { client_id: "r1", style: "again", status: "failed", at: 1, error: "Took too long" } })).toBe("Took too long");
    // Another reader's failure is not this window's to show.
    expect(reexplainFailure({ reexplain: { client_id: "rX", style: "again", status: "failed", at: 1 } })).toBeNull();
  });
});

describe("the rewrite request", () => {
  test("carries the question, the options and the asker's words, and asks for the nudge", () => {
    const req = reexplainRequest({ question: "Ship the cart fix?", options: [{ label: "Ship", description: "goes out today" }, { label: "Revise" }], context_md: ORIGINAL }, "if_no");
    expect(req.prompt).toContain("<question>\nShip the cart fix?\n</question>");
    expect(req.prompt).toContain("1. Ship :: goes out today\n2. Revise");
    expect(req.prompt).toContain(ORIGINAL);
    expect(req.prompt).toContain("if the reader says no");
    expect(req.system).toContain("never change what any option does");
  });
});
