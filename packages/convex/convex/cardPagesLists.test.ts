// Where a decision's closed page is met without opening it: the file it was published from, the lists that name it, its
// discussion, its editor and its readers' key. The page itself is cardPages.test.ts.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { pagesVisibleTo, viewerSeesPage } from "./artifacts";
import { BODY, TITLE, type User, type World, world } from "./cardPages.testkit";

setDefaultTimeout(120_000);

const NEXT = `${BODY}<p>the second card's words</p>`;

/** The page as `user` reads it, or null when it stays shut. */
async function text(w: World, user: User, slug: string, query = ""): Promise<string | null> {
  const unlock = await w.as(user).query(api.artifacts.ownerUnlock, { slug });
  const res = unlock?.m ? await w.serve(slug, `?m=${unlock.m}${query}`) : null;
  return res?.status === 200 ? res.text : null;
}

/** A team session's page, closed before its card is posted: teammates see the session, and only its owner may open the page. */
async function unposted(w: World, extra: Record<string, unknown> = {}) {
  const conv = await w.session("team");
  const project = await w.t.run((ctx: any) => ctx.db.insert("projects", { user_id: w.owner, team_id: w.team, workspace: `team:${w.team}`, title: "Office", status: "active", created_at: 1, updated_at: 1 }));
  const task = await w.t.run((ctx: any) =>
    ctx.db.insert("tasks", { project_id: project, user_id: w.owner, team_id: w.team, workspace: `team:${w.team}`, short_id: "ct-9001", title: "Paint", status: "open", task_type: "task", source: "human", priority: "medium", created_at: 1, updated_at: 1, attempt_count: 0, retry_count: 0 }));
  const page = await w.publish(conv, extra);
  const row = await w.page(page.slug);
  await w.t.run((ctx: any) => ctx.db.patch(row._id, { task_id: task }));
  return { ...page, conv, project, id: row._id };
}

describe("a file published by one card after another", () => {
  test("another session's card gets a page of its own; the first card's page and its people stay as they were", async () => {
    const w = await world();
    const first = await w.card("team");
    const personal = await w.session("personal");
    const second = await w.publish(personal, { content: NEXT });
    await w.ask(personal, { report_slug: second.slug });
    expect(second).toMatchObject({ card_only: true, version: 1 });
    expect(second.slug).not.toBe(first.slug);
    expect(await text(w, w.mate, first.slug)).not.toContain("second card");
    expect(await text(w, w.mate, second.slug)).toBeNull();
    expect(await text(w, w.owner, second.slug)).toContain("second card");
    // Each session's next version lands on its own page, from the card and from a plain publish.
    for (const access of [{ card_only: true }, undefined]) {
      expect((await w.publish(personal, { content: `${NEXT}${!access}`, access })).slug).toBe(second.slug);
      expect((await w.publish(first.conv, { content: `${BODY}${!access}`, access })).slug).toBe(first.slug);
    }
  });

  test("--public from another session opens a new page, never the first card's", async () => {
    const w = await world();
    const first = await w.card("private");
    const open = await w.publish(await w.session("team"), { content: NEXT, access: { card_only: false } });
    expect(open.slug).not.toBe(first.slug);
    expect((await w.serve(open.slug)).status).toBe(200);
    expect((await w.serve(first.slug)).status).toBe(403);
    // With an ordinary page made from the file, a session that filed no card updates that one.
    expect((await w.publish(await w.session("team"), { access: undefined })).slug).toBe(open.slug);
  });

  test("a plain publish from another session leaves the closed page as it was and gets a page of its own, closed too", async () => {
    const w = await world();
    const first = await w.card("team");
    const other = await w.session("personal");
    const own = await w.publish(other, { content: NEXT, access: undefined });
    expect(own).toMatchObject({ card_only: true, version: 1, note: expect.stringMatching(/^New page, closed, because/) });
    expect(own.slug).not.toBe(first.slug);
    expect(await text(w, w.mate, first.slug)).not.toContain("second card");
    expect([await text(w, w.mate, own.slug), (await w.serve(own.slug)).status]).toEqual([null, 403]);
    // Its next version, its decision and its card's publish all stay with that page, for that decision's people.
    const again = await w.publish(other, { content: `${NEXT}2`, access: undefined });
    expect([again.slug, "note" in again]).toEqual([own.slug, false]);
    await w.ask(other, { report_slug: own.slug });
    expect((await w.publish(other, { content: `${NEXT}3` })).slug).toBe(own.slug);
    expect([await text(w, w.mate, own.slug), (await w.page(own.slug)).card_gate.length]).toEqual([null, 1]);
    // By hand, with no session, the file's closed page is the one there is.
    expect((await w.post("/cli/artifacts/publish", { title: "t", content: `${BODY}4`, source_path: "/w/page.html" })).body.card_only).toBe(true);
  });
});

describe("lists name a closed page to the people who may open it", () => {
  /** Every list a teammate reads that could name the page. */
  const named = async (w: World, p: Awaited<ReturnType<typeof unposted>>, user: User): Promise<Record<string, boolean>> => {
    const has = (x: unknown) => JSON.stringify(x ?? null).includes(TITLE);
    const as = w.as(user);
    const pages = await w.t.run(async (ctx: any) => (await pagesVisibleTo(ctx, user)).map((r) => r.row.title));
    const outputs = await w.t.run(async (ctx: any) => viewerSeesPage(ctx, user, await ctx.db.get(p.id)));
    const scopeFeed = async () => {
      const { rows } = (await as.query(api.org.scopeFeed, { scope: { project_ids: [p.project], plan_ids: [] }, team_id: w.team, kinds: ["artifact"] })) as any;
      expect(rows.length).toBe(1);
      return rows;
    };
    return {
      gallery: has(await as.query(api.artifacts.listForWeb, {})),
      tools: has(pages),
      evidence: has(await as.query(api.taskEvidence.get, { task_id: "ct-9001" })),
      outputs,
      org: has(await scopeFeed()),
    };
  };

  test("before the card is posted its owner alone; once it is, the team", async () => {
    const w = await world();
    const p = await unposted(w);
    expect(await named(w, p, w.mate)).toEqual({ gallery: false, tools: false, evidence: false, outputs: false, org: false });
    expect(await named(w, p, w.owner)).toEqual({ gallery: true, tools: true, evidence: true, outputs: true, org: true });
    await w.ask(p.conv, { report_slug: p.slug });
    expect(await named(w, p, w.mate)).toEqual({ gallery: true, tools: true, evidence: true, outputs: true, org: true });
  });

  test("a tool that reads a page by its address is told no title", async () => {
    const w = await world();
    const { slug } = await w.card("private");
    const read = (user_id: User) => w.t.query(internal.mcpTools.pageForRead, { user_id, page: slug });
    expect(await read(w.mate)).toMatchObject({ title: TITLE });
    expect(await read(w.outsider)).toMatchObject({ locked: true, title: "Protected page" });
  });
});

test("an expired page that was closed or had a password is not named; an ordinary one still is", async () => {
  const w = await world();
  const conv = await w.session("team");
  const card = await w.publish(conv);
  const regulated = await w.publish(conv, { source_path: "/w/regulated.html", access: undefined });
  const locked = await w.publish(conv, { source_path: "/w/locked.html", access: { password: "a word" } });
  const ordinary = await w.publish(conv, { source_path: "/w/ordinary.html", access: undefined });
  for (const { slug } of [card, regulated, locked, ordinary]) {
    const { _id } = await w.page(slug);
    await w.t.run((ctx: any) => ctx.db.patch(_id, { expires_at: 1, ...(slug === regulated.slug ? { team_gate: w.team } : {}) }));
  }
  const m = (await w.as(w.mate).query(api.artifacts.ownerUnlock, { slug: card.slug }))?.m ?? "none";
  for (const [slug, named] of [[card.slug, false], [regulated.slug, false], [locked.slug, false], [ordinary.slug, true]] as const) {
    for (const query of ["", `?m=${m}`, "?meta=1", "?app=1", "?thumb=1"]) {
      const res = await w.serve(slug, query);
      expect([slug, query, res.status, res.text.includes(TITLE)]).toEqual([slug, query, 410, named]);
    }
    const read = await w.t.query(internal.mcpTools.pageForRead, { user_id: w.outsider, page: slug });
    expect(JSON.stringify(read).includes(TITLE)).toBe(named);
  }
});

describe("a closed page's discussion", () => {
  const comment = (w: World, user: User, artifact_id: any) =>
    w.as(user).mutation(api.artifacts.submitComments, { artifact_id, author_name: "", from_app: true, deliver: false, client_id: crypto.randomUUID(), comments: [{ text: "Blue, please" }] }) as Promise<any>;

  test("leaves the Threads inbox of someone who once commented and may no longer open the page", async () => {
    const w = await world();
    const { slug } = await w.card("team");
    const id = (await w.page(slug))._id;
    expect((await comment(w, w.mate, id)).error).toBeUndefined();
    const threads = async (user: User) => JSON.stringify(await w.as(user).query(api.threads.listMine, {}));
    expect(await threads(w.mate)).toContain(TITLE);
    await w.t.run(async (ctx: any) => {
      const row = (await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", w.mate).eq("team_id", w.team)).first())!;
      await ctx.db.delete(row._id);
    });
    const after = await threads(w.mate);
    expect(after).not.toContain(TITLE);
    expect(after).not.toContain("Blue, please");
    expect(await threads(w.owner)).toContain("Blue, please");
  });

  test("takes a comment and an edit from the people it admits through every wall, and from no other teammate", async () => {
    const w = await world();
    const p = await unposted(w, { access: { card_only: true, edit_mode: "team" } });
    const edits = async () => !!(await w.t.query(internal.artifacts.teamEditAuth, { slug: p.slug, editor_user_id: w.mate }));
    const comments = async () => !(await comment(w, w.mate, p.id)).error;
    expect([await edits(), await comments()]).toEqual([false, false]);
    const { id: card } = await w.ask(p.conv, { report_slug: p.slug });
    expect([await edits(), await comments()]).toEqual([true, true]);
    // A password is a wall of its own. The team's keys do not pass it for someone who can't read the card.
    await w.post("/cli/artifacts/manage", { slug: p.slug, owner_key: p.owner_key, set: { password: "swatch" } });
    await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.get(card)).conversation_id, { is_private: true, team_visibility: "private" }));
    // Still a page of the team's, through its task.
    expect([await edits(), await comments()]).toEqual([false, false]);
  });
});

describe("the key a card's readers get", () => {
  const reading = async (w: World, conv: any, slug: string, question = TITLE) => {
    const { id, short_id } = await w.ask(conv, { question, report_slug: slug, check: true });
    const { decision } = (await w.post("/cli/decide/show", { decision_id: short_id })).body;
    return { id, query: new URL(decision.reader_pages.report_url).search };
  };

  test("names no account, passes a password on the page, and ends with the reading", async () => {
    const w = await world();
    const conv = await w.session("team");
    const { slug, owner_key } = await w.publish(conv);
    await w.post("/cli/artifacts/manage", { slug, owner_key, set: { password: "swatch" } });
    const { id, query } = await reading(w, conv, slug);
    expect(query).not.toContain(String(w.owner));
    expect(query).not.toContain("k=");
    expect((await w.serve(slug, query)).text).toContain("Two swatches");
    for (const status of ["pending", "answered", "withdrawn"]) {
      await w.t.run((ctx: any) => ctx.db.patch(id, { status }));
      expect((await w.serve(slug, query)).status).toBe(403);
    }
  });

  test("a key kept from one reading opens nothing in the next, and an email wall adds nothing a reader sent to the page", async () => {
    const w = await world();
    const conv = await w.session("team");
    const { slug, owner_key } = await w.publish(conv);
    await w.post("/cli/artifacts/manage", { slug, owner_key, set: { email_gate: true } });
    const { id, query } = await reading(w, conv, slug);
    const shown = await w.serve(slug, `${query}&e=${encodeURIComponent("</script><b>zqx7</b>")}`);
    expect(shown.text).toContain("Two swatches");
    expect(shown.text.includes("zqx7")).toBe(false);
    await w.t.run(async (ctx: any) => ctx.db.patch(id, { check_version: (await ctx.db.get(id)).check_version + 1 }));
    expect((await w.serve(slug, query)).status).toBe(403);
  });

  test("opens nothing on a page that has only a password and no card", async () => {
    const w = await world();
    const conv = await w.session("team");
    const { slug } = await w.publish(conv);
    const { query } = await reading(w, conv, slug);
    const walled = await w.publish(conv, { source_path: "/w/walled.html", access: { password: "swatch" } });
    expect((await w.page(walled.slug)).card_gate).toBeUndefined();
    expect((await w.serve(slug, query)).text).toContain("Two swatches");
    expect((await w.serve(walled.slug, query)).text).not.toContain("Two swatches");
    for (const part of ["&meta=1", "&app=1"]) expect((await w.serve(walled.slug, `${query}${part}`)).status).toBe(403);
  });

  test("opens its own card's page and no other, and the key can't be pointed elsewhere", async () => {
    const w = await world();
    const conv = await w.session("team");
    const [a, b] = [await w.publish(conv), await w.publish(conv, { source_path: "/w/other.html" })];
    const [first, second] = [await reading(w, conv, a.slug), await reading(w, conv, b.slug, "And the door?")];
    expect((await w.serve(b.slug, first.query)).status).toBe(403);
    expect((await w.serve(a.slug, first.query.replace(String(first.id), String(second.id)))).status).toBe(403);
    expect((await w.serve(a.slug, first.query)).status).toBe(200);
  });
});

test("a team that turns public sharing off keeps the live data of its decisions' closed pages, and loses an open one's", async () => {
  const w = await world();
  const conv = await w.session("team");
  await w.t.run((ctx: any) => ctx.db.patch(w.team, { policy: { public_sharing_disabled: true } }));
  const data = { workspace: `team:${w.team}`, queries: { done: { reader: "tasks", args: { view: "status" } } } };
  const { slug, owner_key } = await w.publish(conv, { data });
  await w.ask(conv, { report_slug: slug });
  const m = (await w.as(w.mate).query(api.artifacts.ownerUnlock, { slug }))!.m;
  expect((await w.serve(slug, `/_data?m=${m}`)).status).toBe(200);
  expect((await w.post("/cli/artifacts/publish", { title: TITLE, content: BODY, source_path: "/w/open.html", session_ref: String(conv), data })).status).toBe(403);
  await w.post("/cli/artifacts/manage", { slug, owner_key, set: { card_only: false } });
  expect((await w.serve(slug, "/_data")).status).toBe(403);
});

test("with public sharing off, a file whose only page a decision closed is published again with live data by another session, closed; an open one is still refused", async () => {
  const w = await world();
  const [conv, other] = [await w.session("team"), await w.session("team")];
  const data = { workspace: `team:${w.team}`, queries: { done: { reader: "tasks", args: { view: "status" } } } };
  const { slug } = await w.publish(conv, { data, access: undefined });
  await w.ask(conv, { report_slug: slug });
  await w.t.run((ctx: any) => ctx.db.patch(w.team, { policy: { public_sharing_disabled: true } }));
  const again = (extra: Record<string, unknown> = {}) => w.post("/cli/artifacts/publish", { title: TITLE, content: BODY, source_path: "/w/page.html", session_ref: String(other), data, ...extra });
  for (const extra of [{ force_new: true }, { access: { card_only: false } }, { source_path: "/w/unseen.html" }]) expect((await again(extra)).status).toBe(403);
  const res = await again();
  expect(res).toMatchObject({ status: 200, body: { card_only: true, updated: false } });
  expect(res.body.slug).not.toBe(slug);
  expect((await w.serve(res.body.slug)).status).toBe(403);
});
