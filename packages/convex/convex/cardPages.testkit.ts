// The small world the tests of a decision's pages run in (cardPages.test.ts, cardPagesLists.test.ts): two teams, their
// people, and the routes `cast decide`, `cast publish` and a browser use, under convex-test.
import { expect } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

export type User = Id<"users">;
export const TITLE = "Paint the office blue or green?";
export const BODY = "<h1>Two swatches</h1>";
export const OPTIONS = [{ label: "Blue", description: "calm" }, { label: "Green", description: "fresh" }];

export async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const user = (name: string) => ctx.db.insert("users", { name, email: `${name.toLowerCase()}@example.test` });
    const [owner, mate, admin, outsider] = [await user("Olive"), await user("Milo"), await user("Ada"), await user("Otto")];
    const team = await ctx.db.insert("teams", { name: "Studio", invite_code: "STUDIO12", created_at: 1 });
    const other = await ctx.db.insert("teams", { name: "Annex", invite_code: "ANNEX123", created_at: 1 });
    const join = (user_id: User, team_id: Id<"teams">, role: string) => ctx.db.insert("team_memberships", { user_id, team_id, role, joined_at: 1 });
    await join(owner, team, "member");
    await join(mate, team, "member");
    await join(admin, team, "admin");
    await join(outsider, other, "member");
    return { owner, mate, admin, outsider, team, other } as { owner: User; mate: User; admin: User; outsider: User; team: Id<"teams">; other: Id<"teams"> };
  });
  const secret = `bound_${ids.owner}`;
  await t.run(async (ctx: any) => {
    await ctx.db.insert("api_tokens", { user_id: ids.owner, token_hash: await hashToken(secret), name: "mac", created_at: 1, last_used_at: 1, device_id: "mac" });
    await ctx.db.insert("devices", { user_id: ids.owner, device_id: "mac", label: "mac", platform: "darwin", last_seen: 1 });
  });
  const api_token = presentToken(secret, "mac");
  const as = (user: User) => t.withIdentity({ subject: `${user}|session` });

  const session = (kind: "team" | "private" | "personal") =>
    t.run((ctx: any) =>
      ctx.db.insert("conversations", {
        user_id: ids.owner, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1, message_count: 0, status: "active",
        is_private: kind !== "team",
        ...(kind === "personal" ? {} : { team_id: ids.team }),
        ...(kind === "team" ? { team_visibility: "full" } : {}),
      }),
    ) as Promise<Id<"conversations">>;
  /** Lets the jobs a call queued finish: convex-test keeps one transaction for the whole world, so a job still running takes a page file's write down with it. */
  const settled = async () => { await new Promise((done) => setTimeout(done, 5)); await t.finishInProgressScheduledFunctions(); };
  const post = async (path: string, body: Record<string, unknown>) => {
    if (path === "/cli/artifacts/publish") await settled();
    const res = await t.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token, ...body }) });
    return { status: res.status, body: await res.json() };
  };
  /** What `cast decide --report` sends for a page file. */
  const publish = async (conv: Id<"conversations">, extra: Record<string, unknown> = {}) => {
    const res = await post("/cli/artifacts/publish", { title: TITLE, content: BODY, source_path: "/w/page.html", session_ref: String(conv), access: { card_only: true }, ...extra });
    expect(res.body.error).toBeUndefined();
    return res.body as { slug: string; owner_key: string; card_only: boolean; version: number };
  };
  const ask = async (conv: Id<"conversations">, extra: Record<string, unknown>) => {
    const res = await post("/cli/decide", { session_id: String(conv), question: TITLE, options: OPTIONS, blocking: true, ...extra });
    expect(res.body.error).toBeUndefined();
    return res.body as { id: Id<"session_decisions">; short_id: string };
  };
  /** A decision from before the server closed the pages it takes up: its open pages are still open. */
  const askedBefore = async (conv: Id<"conversations">, extra: Record<string, unknown>) => {
    const open: Array<{ _id: any }> = await t.run(async (ctx: any) => (await ctx.db.query("artifacts").collect()).filter((p: any) => !p.card_gate));
    const card = await ask(conv, extra);
    await t.run(async (ctx: any) => {
      for (const { _id } of open) await ctx.db.patch(_id, { card_gate: undefined });
      await ctx.db.patch(card.id, { closed_pages: undefined });
      for (const table of ["page_clears", "pending_messages"]) for (const row of await ctx.db.query(table).collect()) await ctx.db.delete(row._id);
    });
    return card;
  };
  /** Olive's machine reports in, so readers the server starts have somewhere to run. */
  const machineOnline = () => t.run(async (ctx: any) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.patch(d._id, { last_seen: Date.now() }); });
  const serve = async (slug: string, query = "") => {
    const res = await t.fetch(`/cli/a/${slug}${query}`, { method: "GET" });
    return { status: res.status, text: await res.text(), cache: res.headers.get("Cache-Control") };
  };
  /** Opens the page as `user` does: the key the app hands them, then the page itself. */
  const opens = async (user: User, slug: string) => {
    const unlock = await as(user).query(api.artifacts.ownerUnlock, { slug });
    if (!unlock?.m) return false;
    const page = await serve(slug, `?m=${unlock.m}`);
    return page.status === 200 && page.text.includes("Two swatches");
  };
  const page = (slug: string) => t.run((ctx: any) => ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first());
  const card = async (kind: "team" | "private" | "personal", extra: Record<string, unknown> = {}) => {
    const conv = await session(kind);
    const { slug, owner_key } = await publish(conv);
    return { conv, slug, owner_key, ...(await ask(conv, { report_slug: slug, ...extra })) };
  };
  return { t, ...ids, api_token, as, session, post, publish, ask, askedBefore, serve, machineOnline, opens, page, card };
}
export type World = Awaited<ReturnType<typeof world>>;
