// A page published with a decision card opens for its owner and for every
// signed-in member of the card's team and whoever may read the card, and for nobody else (lib/cardPages). Runs the routes `cast
// decide`, `cast publish` and a browser use, under convex-test.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import { pageEmbedUrl } from "@codecast/shared/contracts";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { cachePolicy } from "./artifactsHttp";

setDefaultTimeout(120_000);

type User = Id<"users">;
const TITLE = "Paint the office blue or green?";
const BODY = "<h1>Two swatches</h1>";
const OPTIONS = [{ label: "Blue", description: "calm" }, { label: "Green", description: "fresh" }];

async function world() {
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
  const post = async (path: string, body: Record<string, unknown>) => {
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
  return { t, ...ids, api_token, as, session, post, publish, ask, serve, opens, page, card };
}
type World = Awaited<ReturnType<typeof world>>;

/** Nothing about the page reaches this visitor by any address it answers at. */
async function refused(w: World, slug: string, user: User | null) {
  const who: any = user ? w.as(user) : w.t;
  expect(await who.query(api.artifacts.ownerUnlock, { slug })).toBeNull();
  expect(await who.query(api.artifacts.embedInfo, { pages: [{ slug }] })).toEqual([{ slug, gated: true, locked: true, kind: "html" }]);
  expect((await who.query(api.artifacts.getShared, { slug })).title).toBe("Protected page");
  const minted = await who.mutation(api.artifacts.mintCommentIdentity, { slug });
  expect(minted.token).toBeUndefined();
}

describe("a page published with a card", () => {
  test("signed out: no page, title, picture, data or version, and no copy may be kept", async () => {
    const w = await world();
    const { slug } = await w.card("team");
    await refused(w, slug, null);
    // A thumbnail exists, so its refusal is the gate's.
    await w.t.run(async (ctx: any) => {
      const row = await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
      await ctx.db.patch(row._id, { thumb_storage_id: await ctx.storage.store(new Blob(["png"])) });
    });
    for (const [query, status] of [["", 403], ["?m=guess", 403], ["?v=1", 403], ["?source=1", 403], ["?edit=1", 403], ["?meta=1", 403], ["?app=1", 403], ["?thumb=1", 404], ["?icon=64", 404], ["/_data", 404], ["/a.png", 404]] as const) {
      const res = await w.serve(slug, query);
      expect([query, res.status]).toEqual([query, status]);
      expect(res.text).not.toContain("office");
      expect(res.text).not.toContain("swatches");
      expect(res.cache ?? "").not.toContain("public");
    }
    const shut = await w.serve(slug);
    expect(shut.cache).toBe("private, no-store");
    expect(shut.text).toContain("Part of a decision");
    expect(shut.text).toContain("team members");
    expect(shut.text).toContain("/pages/auth?slug=");
    expect(await w.t.mutation(api.artifacts.recordView, { slug })).toEqual({ ok: false });
    // What an admitted reader gets is no shared cache's to keep either.
    const m = (await w.as(w.mate).query(api.artifacts.ownerUnlock, { slug }))!.m;
    expect((await w.serve(slug, `?m=${m}`)).cache).toBe("private, no-store");
    expect(cachePolicy(await w.page(slug))).toBe("private, no-store");
  });

  test("the owner, a teammate and a team admin read it; an account outside the team does not", async () => {
    const w = await world();
    const { slug } = await w.card("team");
    expect(await w.opens(w.owner, slug)).toBe(true);
    expect(await w.opens(w.mate, slug)).toBe(true);
    expect(await w.opens(w.admin, slug)).toBe(true);
    await refused(w, slug, w.outsider);
    // Pointing a genuine key at another account makes no key for it.
    const m = (await w.as(w.mate).query(api.artifacts.ownerUnlock, { slug }))!.m!;
    expect((await w.serve(slug, `?m=${w.outsider}.${m.split(".")[1]}`)).status).toBe(403);
  });

  test("before its card is posted it opens for its owner alone", async () => {
    const w = await world();
    const { slug, card_only } = await w.publish(await w.session("team"));
    expect(card_only).toBe(true);
    expect(await w.opens(w.owner, slug)).toBe(true);
    await refused(w, slug, w.mate);
  });

  test("an embed in the card and one in the conversation both get the reader's key, web and phone alike", async () => {
    const w = await world();
    const { slug, id } = await w.card("team");
    const [inCard] = await w.as(w.mate).query(api.artifacts.embedInfo, { pages: [{ slug, decision: id }] });
    const [inThread] = await w.as(w.mate).query(api.artifacts.embedInfo, { pages: [{ slug }] });
    for (const info of [inCard, inThread] as any[]) {
      expect(info).toMatchObject({ gated: true, title: TITLE });
      expect((await w.serve(slug, `?embed=1&m=${info.m}`)).text).toContain("Two swatches");
    }
  });

  test("a personal card: its owner, nobody else", async () => {
    const w = await world();
    const { slug } = await w.card("personal");
    expect(await w.opens(w.owner, slug)).toBe(true);
    await refused(w, slug, w.mate);
    await refused(w, slug, null);
  });

  test("a private session's card inside a team: the page opens for the whole team, the card itself still does not", async () => {
    const w = await world();
    const { slug, id } = await w.card("private");
    for (const user of [w.owner, w.mate, w.admin]) expect(await w.opens(user, slug)).toBe(true);
    await refused(w, slug, w.outsider);
    await refused(w, slug, null);
    expect(await w.t.run(async (ctx: any) => (await import("./lib/decisionAccess")).userMayRead(ctx, w.mate, await ctx.db.get(id)))).toBe(false);
  });

  test("the app of today and the phone frame it for a teammate by its slug alone, with or without its decision", async () => {
    const w = await world();
    const { slug, id } = await w.card("private");
    for (const ref of [{ slug, decision: id }, { slug }]) {
      const [info] = (await w.as(w.mate).query(api.artifacts.embedInfo, { pages: [ref] })) as any[];
      expect(info).toMatchObject({ gated: true, title: TITLE });
      expect(info.locked).toBeUndefined();
      const framed = new URL(pageEmbedUrl("https://some.convex.site", slug, "dark", `&m=${info.m}`, info.version, true));
      expect(await w.serve(slug, framed.search)).toMatchObject({ status: 200, text: expect.stringContaining("Two swatches") });
    }
    expect(await w.as(w.mate).query(api.artifacts.discussionForApp, { slug })).toMatchObject({ slug, title: TITLE });
    // The plain address an older command line prints: the browser's sign-in step hands the teammate a key for it.
    expect((await w.as(w.mate).mutation(api.artifacts.mintCommentIdentity, { slug })).token).toBeTruthy();
  });

  test("someone asked from outside the card's team opens it, on the phone's path too; a stranger does not", async () => {
    const w = await world();
    const { slug, id } = await w.card("private");
    const stranger = (await w.t.run((ctx: any) => ctx.db.insert("users", { name: "Sten", email: "sten@example.test" }))) as User;
    await refused(w, slug, w.outsider);
    await w.t.run((ctx: any) => ctx.db.patch(id, { asked_user_ids: [w.outsider] }));
    expect(await w.opens(w.outsider, slug)).toBe(true);
    for (const ref of [{ slug, decision: id }, { slug }]) {
      const [info] = (await w.as(w.outsider).query(api.artifacts.embedInfo, { pages: [ref] })) as any[];
      expect(info).toMatchObject({ gated: true, title: TITLE });
      expect(info.locked).toBeUndefined();
    }
    for (const user of [stranger, null]) await refused(w, slug, user);
    // Asked no more: the key they were handed is shut.
    const m = (await w.as(w.outsider).query(api.artifacts.ownerUnlock, { slug }))!.m;
    await w.t.run((ctx: any) => ctx.db.patch(id, { asked_user_ids: [w.owner] }));
    expect((await w.serve(slug, `?m=${m}`)).status).toBe(403);
    await refused(w, slug, w.outsider);
  });

  test("a former member who can't read the card does not; one who is still asked does", async () => {
    const w = await world();
    const { slug, id } = await w.card("team");
    const m = (await w.as(w.mate).query(api.artifacts.ownerUnlock, { slug }))!.m;
    await w.t.run(async (ctx: any) => ctx.db.delete((await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", w.mate).eq("team_id", w.team)).first())._id));
    await refused(w, slug, w.mate);
    expect((await w.serve(slug, `?m=${m}`)).status).toBe(403);
    await w.t.run((ctx: any) => ctx.db.patch(id, { asked_user_ids: [w.mate] }));
    expect(await w.opens(w.mate, slug)).toBe(true);
  });

  test("a regulated page on a card opens for its own team alone, whoever is asked", async () => {
    const w = await world();
    const { slug, id } = await w.card("team");
    const row = await w.page(slug);
    await w.t.run(async (ctx: any) => { await ctx.db.patch(row._id, { team_gate: w.team }); await ctx.db.patch(id, { asked_user_ids: [w.outsider] }); });
    await refused(w, slug, w.outsider);
    expect(await w.opens(w.mate, slug)).toBe(true);
  });

  test("a private session's card whose team is missing or in doubt: its owner, nobody else", async () => {
    const doubts: Array<[string, (w: World, card: { id: Id<"session_decisions">; conv: Id<"conversations"> }, ctx: any) => Promise<unknown>]> = [
      ["no team on the card", (w, c, ctx) => ctx.db.patch(c.id, { team_id: undefined })],
      ["another team on the card than its session is in", (w, c, ctx) => ctx.db.patch(c.id, { team_id: w.other })],
      ["its session left the team and the card did not follow", (w, c, ctx) => ctx.db.patch(c.conv, { team_id: undefined })],
      ["its task belongs to another team", async (w, c, ctx) => ctx.db.patch(c.id, { task_id: await ctx.db.insert("tasks", { user_id: w.owner, team_id: w.other, short_id: "ct-1", title: "Paint", status: "open", priority: "medium", task_type: "task", source: "human", created_at: 1, updated_at: 1 }) })],
      ["the team was deleted", (w, c, ctx) => ctx.db.patch(w.team, { deleted_at: 2 })],
      ["its owner is not in the team", async (w, c, ctx) => ctx.db.delete((await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", w.owner).eq("team_id", w.team)).first())._id)],
      ["the card is gone", (w, c, ctx) => ctx.db.delete(c.id)],
    ];
    for (const [doubt, make] of doubts) {
      const w = await world();
      const { slug, id, conv } = await w.card("private");
      const m = (await w.as(w.mate).query(api.artifacts.ownerUnlock, { slug }))!.m;
      expect(await w.opens(w.mate, slug)).toBe(true);
      await w.t.run((ctx: any) => make(w, { id, conv }, ctx));
      expect([doubt, await w.opens(w.owner, slug)]).toEqual([doubt, true]);
      for (const user of [w.mate, w.outsider, null]) await refused(w, slug, user);
      expect([doubt, (await w.serve(slug, `?m=${m}`)).status]).toEqual([doubt, 403]);
    }
  });

  test("a password its author put on the page still stands before a teammate who can't read the card", async () => {
    const w = await world();
    const { slug, owner_key } = await w.card("private");
    expect((await w.post("/cli/artifacts/manage", { slug, owner_key, set: { password: "teal" } })).body.error).toBeUndefined();
    expect((await w.page(slug)).password_hash).toBeTruthy();
    const handed = (await w.as(w.mate).query(api.artifacts.ownerUnlock, { slug }))!;
    expect([!!handed.m, handed.k]).toEqual([true, null]);
    const wall = await w.serve(slug, `?m=${handed.m}`);
    expect(wall.text).toContain("password protected");
    expect(wall.text).not.toContain("Two swatches");
    expect(await w.as(w.mate).query(api.artifacts.embedInfo, { pages: [{ slug }] })).toEqual([{ slug, gated: true, locked: true, kind: "html" }]);
    expect(await w.as(w.mate).query(api.artifacts.discussionForApp, { slug })).toBeNull();
    // The password they were given opens it, and only together with the team's key.
    const { k } = (await w.post("/cli/artifacts/unlock", { slug, password: "teal" })).body;
    expect((await w.serve(slug, `?m=${handed.m}&k=${k}`)).text).toContain("Two swatches");
    expect((await w.serve(slug, `?k=${k}`)).status).toBe(403);
    // Its owner is past it, as on any page.
    expect((await w.as(w.owner).query(api.artifacts.ownerUnlock, { slug }))!.k).toBe(k);
  });

  test("leaving the team, or the session moving out of it, shuts a key already handed out; turning the session private does not", async () => {
    const w = await world();
    const { slug, conv } = await w.card("team");
    const key = async (user: User) => (await w.as(user).query(api.artifacts.ownerUnlock, { slug }))!.m!;
    const [mate, admin] = [await key(w.mate), await key(w.admin)];
    expect((await w.serve(slug, `?m=${mate}`)).status).toBe(200);
    await w.t.run(async (ctx: any) => {
      const row = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", w.mate).eq("team_id", w.team)).first();
      await ctx.db.delete(row._id);
    });
    expect((await w.serve(slug, `?m=${mate}`)).status).toBe(403);
    await refused(w, slug, w.mate);
    expect((await w.serve(slug, `?m=${admin}`)).status).toBe(200);
    const { patchConversationVisibility } = await import("./lib/conversationVisibility");
    const change = (updates: any) => w.t.run(async (ctx: any) => { await patchConversationVisibility(ctx, await ctx.db.get(conv), updates); });
    await change({ is_private: true, team_visibility: "private" });
    expect((await w.serve(slug, `?m=${admin}`)).status).toBe(200);
    await change({ team_id: undefined });
    expect((await w.serve(slug, `?m=${admin}`)).status).toBe(403);
    expect(await w.opens(w.owner, slug)).toBe(true);
  });

  test("an option's page follows the card, and so does a page a later edit brings", async () => {
    const w = await world();
    const conv = await w.session("team");
    const option = await w.publish(conv, { source_path: "/w/blue.html" });
    const { short_id } = await w.ask(conv, { options: [{ ...OPTIONS[0], page_slug: option.slug }, OPTIONS[1]] });
    expect(await w.opens(w.mate, option.slug)).toBe(true);
    await refused(w, option.slug, w.outsider);

    const late = await w.publish(conv, { source_path: "/w/late.html" });
    await refused(w, late.slug, w.mate);
    expect((await w.post("/cli/decide", { action: "edit", session_id: String(conv), decision_id: short_id, report_slug: late.slug })).body.error).toBeUndefined();
    expect(await w.opens(w.mate, late.slug)).toBe(true);

    // A new version of the page keeps its address and who it opens for.
    const v2 = await w.publish(conv, { source_path: "/w/late.html", content: `${BODY}<p>v2</p>` });
    expect(v2).toMatchObject({ slug: late.slug, version: 2, card_only: true });
    expect(await w.opens(w.mate, late.slug)).toBe(true);
    await refused(w, late.slug, null);
  });

  test("another account's card naming the page opens nothing", async () => {
    const w = await world();
    const { slug } = await w.card("personal");
    const theirs = await w.t.run(async (ctx: any) => {
      const conversation_id = await ctx.db.insert("conversations", { user_id: w.outsider, agent_type: "claude_code", session_id: "s-other", started_at: 1, updated_at: 1, message_count: 0, is_private: true, status: "active" });
      const { askCore } = await import("./sessionDecisions");
      return await askCore(ctx, { userId: w.outsider }, { session_id: String(conversation_id), question: "Mine?", options: OPTIONS, report_slug: slug });
    });
    expect(theirs.error).toBeUndefined();
    expect(await w.as(w.outsider).query(api.artifacts.ownerUnlock, { slug, decision: String(theirs.id) })).toBeNull();
    await refused(w, slug, w.outsider);
  });

  test("a run's card through another account's session opens the closed pages of the run's own account alone", async () => {
    const w = await world();
    const conv = await w.session("private");
    const { slug: hers } = await w.publish(conv);
    const { slug: his } = await w.publish(conv, { source_path: "/w/run.html" });
    const { askCore } = await import("./sessionDecisions");
    const asked = await w.t.run(async (ctx: any) => {
      await ctx.db.patch((await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", his)).first())._id, { user_id: w.mate });
      const workflow_run_id = await ctx.db.insert("workflow_runs", { user_id: w.mate, spawner_conversation_id: conv, status: "running", node_statuses: [], created_at: 1, updated_at: 1 });
      return await askCore(ctx, { userId: w.mate }, { session_id: String(conv), workflow_run_id, question: "Which one?", options: [{ ...OPTIONS[0], page_slug: his }, OPTIONS[1]], report_slug: hers });
    });
    expect(asked.error).toBeUndefined();
    const readers = (ids: User[]) => w.t.run((ctx: any) => ctx.db.patch(asked.id, { asked_user_ids: ids }));
    await readers([w.owner, w.mate]);
    expect([await w.opens(w.mate, hers), await w.opens(w.mate, his), await w.opens(w.owner, his)]).toEqual([false, true, true]);
    expect((await w.page(hers)).card_gate).toEqual([]);
    // The session's account editing the card in passing does not vouch for what the run named.
    expect((await w.post("/cli/decide", { action: "edit", decision_id: String(asked.id), question: "Which one, then?" })).body.error).toBeUndefined();
    expect(await w.opens(w.mate, hers)).toBe(false);
  });
});

describe("pages that already exist", () => {
  test("an open page attached by its link stays open", async () => {
    const w = await world();
    const conv = await w.session("team");
    const { slug } = await w.publish(conv, { access: undefined });
    const before = await w.page(slug);
    const card = await w.ask(conv, { report_slug: slug });
    expect(await w.page(slug)).toEqual(before);
    // The command is told which of the card's pages are open, asked, asked again or edited; a closed one is not among them.
    const closed = await w.publish(conv, { source_path: "/tmp/closed.html" });
    const options = [{ ...OPTIONS[0], page_slug: closed.slug }, OPTIONS[1]];
    const edited = await w.post("/cli/decide", { action: "edit", decision_id: String(card.id), options });
    expect([card, await w.ask(conv, { report_slug: slug, options }), edited].map((r: any) => (r.body ?? r).open_pages)).toEqual([[slug], [slug], [slug]]);
    const open = await w.serve(slug);
    expect(open.status).toBe(200);
    expect(open.text).toContain("Two swatches");
    expect(open.cache).toContain("public");
    expect((await w.t.query(api.artifacts.getShared, { slug }))?.title).toBe(TITLE);
  });

  test("an open page republished from the same file by a card stays open, changed or not, and says so", async () => {
    const w = await world();
    const conv = await w.session("team");
    const { slug } = await w.publish(conv, { access: undefined });
    for (const content of [BODY, `${BODY}<p>v2</p>`]) {
      expect(await w.publish(conv, { content })).toMatchObject({ slug, card_only: false });
      await w.ask(conv, { report_slug: slug });
      expect((await w.page(slug)).card_gate).toBeUndefined();
      expect((await w.serve(slug)).status).toBe(200);
    }
  });

  test("a closed page republished by a plain publish stays closed", async () => {
    const w = await world();
    const { slug, conv } = await w.card("team");
    await w.publish(conv, { access: undefined, content: `${BODY}<p>v2</p>` });
    await refused(w, slug, null);
    expect(await w.opens(w.mate, slug)).toBe(true);
  });
});

describe("opening a card's page on purpose", () => {
  test("the owner's set opens it; so does publishing it open", async () => {
    const w = await world();
    const { slug, owner_key, conv } = await w.card("team");
    const set = await w.post("/cli/artifacts/manage", { slug, owner_key, set: { card_only: false } });
    expect(set.body).toMatchObject({ ok: true, access: { card_only: false } });
    expect((await w.serve(slug)).status).toBe(200);
    // It stays open through the card's next version.
    expect((await w.publish(conv, { content: `${BODY}<p>v2</p>` })).card_only).toBe(false);
    expect((await w.serve(slug)).status).toBe(200);

    const open = await w.publish(conv, { source_path: "/w/open.html", access: { card_only: false } });
    expect(open.card_only).toBe(false);
    expect((await w.serve(open.slug)).status).toBe(200);
  });
});

describe("a card's readers", () => {
  test("the address in a reader's brief opens the page with no sign-in; the card itself shows the plain one", async () => {
    const w = await world();
    const conv = await w.session("private");
    const report = await w.publish(conv);
    const option = await w.publish(conv, { source_path: "/w/blue.html" });
    const { short_id } = await w.ask(conv, { report_slug: report.slug, options: [{ ...OPTIONS[0], page_slug: option.slug }, OPTIONS[1]], check: true });
    const { decision } = (await w.post("/cli/decide/show", { decision_id: short_id })).body;
    expect(decision.status).toBe("checking");
    expect(decision.report_url).toMatch(new RegExp(`/a/${report.slug}$`));
    for (const [url, slug] of [[decision.reader_pages.report_url, report.slug], [decision.reader_pages.options[0].url, option.slug]]) {
      const address = new URL(url);
      expect(address.pathname).toBe(`/a/${slug}`);
      // /a/<slug> forwards its query to the serve route (web server/artifactRedirect.ts).
      const read = await w.serve(slug, address.search);
      expect(read.status).toBe(200);
      expect(read.text).toContain("Two swatches");
    }
  });

  test("readers the server starts again are handed the same key", async () => {
    const w = await world();
    const conv = await w.session("team");
    const { slug } = await w.publish(conv);
    const { id } = await w.ask(conv, { report_slug: slug, check: true });
    await w.t.run((ctx: any) => ctx.db.patch(id, { created_at: Date.now() - 86_400_000 }));
    expect(await w.t.mutation(internal.cardRescue.move, { decision_id: id })).toBe("start");
    const prompts: string[] = await w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).map((m: any) => String(m.content)));
    const briefs = prompts.filter((p) => p.includes("Its page: "));
    expect(briefs.length).toBe(2);
    for (const brief of briefs) {
      const address = new URL(brief.match(/Its page: (\S+)/)![1]);
      expect((await w.serve(slug, address.search)).text).toContain("Two swatches");
    }
  });
});
