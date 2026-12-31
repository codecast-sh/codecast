// The real CLI against the Convex HTTP routes, with the shared in-memory backend.
import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeDecisionPageReferencesDb } from "./lib/decisionParkWake";
import { userMayRead } from "./lib/decisionAccess";
import { finishPageIndex } from "./pagesShown.testkit";
import { OPTIONS, type World, world } from "./cardPages.testkit";
import { attachedPages, pageAccessLine } from "../../cli/src/decidePages";

async function cli(w: World, run: (publish: (args: string[], input: string) => Promise<{ code: number; out: string; err: string }>) => Promise<void>, beforeWrite?: () => Promise<void>, indexReady = true) {
  if (indexReady) await finishPageIndex(w);
  const home = mkdtempSync(join(tmpdir(), "pages-shown-cli-"));
  const config = join(home, ".codecast");
  mkdirSync(config);
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const part of req) body += part;
      const input = JSON.parse(body);
      if (req.url === "/cli/artifacts/audience" && input.from_list && !input.dry_run) await beforeWrite?.();
      const response = await w.t.fetch(req.url!, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      res.writeHead(response.status, { "Content-Type": "application/json" });
      res.end(await response.text());
    } catch { res.writeHead(500); res.end("{}"); }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address() as { port: number };
  writeFileSync(join(config, "config.json"), JSON.stringify({ auth_token: w.api_token, convex_url: `http://127.0.0.1:${address.port}` }));
  writeFileSync(join(config, "update-state.json"), JSON.stringify({ lastCheck: new Date().toISOString() }));
  try {
    await run(async (args, input) => {
      const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../../cli/src/main.ts"), "publish", ...args], {
        env: { ...process.env, HOME: home, CODECAST_DIR: config, CODECAST_NO_AUTOSTART: "1", CODECAST_NO_AUTO_UPDATE: "1", NO_COLOR: "1" },
        stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code, out, err };
    });
  } finally { await new Promise<void>((done) => server.close(() => done())); }
}

async function page(w: World, path: string) {
  const session = await w.session("team");
  const { slug } = await w.publish(session, { source_path: path, access: undefined });
  await w.askedBefore(session, { report_slug: slug });
  return slug;
}

for (const requestedPublic of [false, true]) test(`an expired public file republished as a decision report is not described as open${requestedPublic ? " with --public" : " for its decision"}`, async () => {
  const w = await world();
  const session = await w.session("team");
  const source_path = "/w/expired-report.html";
  const { slug } = await w.publish(session, { access: undefined, source_path });
  const row = await w.page(slug);
  await w.t.run((ctx) => ctx.db.patch(row._id, { expires_at: 1 }));
  const republished = await w.publish(session, { source_path, access: { card_only: !requestedPublic } });
  expect([republished.slug, republished.card_only]).toEqual([slug, false]);
  const posted = await w.post("/cli/decide", { session_id: String(session), question: "Which?", options: OPTIONS, blocking: true, report_slug: slug });
  expect(posted.body.error).toBeUndefined();
  const published = [{ ...republished, url: `https://codecast.sh/a/${slug}` }];
  const { open, shut } = attachedPages(posted.body, [slug], published);
  const line = pageAccessLine(published, requestedPublic, open, shut)!;
  expect(line).toContain("The link alone did not open it when the decision was posted");
  expect(line).not.toContain("it opens for you");
  expect(line).not.toContain("--public");
  expect((await w.serve(slug)).status).toBe(410);
  expect(await w.opens(w.owner, slug)).toBe(false);
  expect((await w.page(slug)).card_gate).toBeUndefined();
  await w.t.run((ctx) => ctx.db.patch(row._id, { expires_at: undefined }));
  expect((await w.serve(slug)).status).toBe(200);
});

test("an expired report does not hide the confirmed public option page in the access notice", async () => {
  const w = await world();
  const session = await w.session("team");
  const source_path = "/w/expired-report.html";
  const report = await w.publish(session, { source_path, access: undefined });
  const row = await w.page(report.slug);
  await w.t.run((ctx) => ctx.db.patch(row._id, { expires_at: 1 }));
  const republished = await w.publish(session, { source_path, access: { card_only: false } });
  const option = await w.publish(session, { source_path: "/w/public-option.html", access: { card_only: false } });
  const posted = await w.post("/cli/decide", { session_id: String(session), question: "Which?", report_slug: report.slug, options: [{ ...OPTIONS[0], page_slug: option.slug }, OPTIONS[1]], blocking: true });
  expect(posted.body.error).toBeUndefined();
  const published = [republished, option].map((page) => ({ ...page, url: `https://codecast.sh/a/${page.slug}` }));
  const { open, shut } = attachedPages(posted.body, published.map((page) => page.slug), published);
  expect([open, shut]).toEqual([[option.slug], []]);
  const lines = pageAccessLine(published, true, open, shut)!.split("\n");
  const publicLine = lines.find((line) => line.includes("anyone with the link (--public)"));
  expect(publicLine).toContain(published[1].url);
  expect(publicLine).not.toContain(published[0].url);
  const unavailableLine = lines.find((line) => line.includes("The link alone did not open it"));
  expect(unavailableLine).toContain(published[0].url);
  expect(unavailableLine).not.toContain(published[1].url);
  expect((await w.serve(report.slug)).status).toBe(410);
  expect((await w.serve(option.slug)).status).toBe(200);
});

test("a real list with an unreadable team decision changes no pages, while named closes still work", async () => {
  const w = await world();
  const slugs = [await page(w, "/w/first.html"), await page(w, "/w/second.html")];
  await w.t.run(async (ctx) => {
    const conversation_id = await ctx.db.insert("conversations", { user_id: w.mate, session_id: "private-test-session", started_at: 1, updated_at: 1, message_count: 0, status: "active", is_private: true, team_id: w.team });
    await ctx.db.insert("session_decisions", { conversation_id, session_id: "private-test-session", user_id: w.mate, asked_user_ids: [w.mate], team_id: w.team, question: "Which?", options: [{ ...OPTIONS[0], page_slug: slugs[0] }, OPTIONS[1]], blocking: true, status: "pending", created_at: 1 });
  });
  await cli(w, async (publish) => {
    const result = await publish(["set", "-", "--team", "--json"], slugs.join("\n"));
    expect(result.code).toBe(1);
    expect(result.err).toContain("Nothing was closed. Close pages one by one by name.");
    expect(result.out.trim().split("\n").map((line) => JSON.parse(line))).toEqual(slugs.map((slug) => ({ slug, result: "not_known", note: "This page was not closed. Close pages one by one by name." })));
    for (const slug of slugs) expect((await w.page(slug)).card_gate).toBeUndefined();
    expect((await publish(["set", slugs[1], "--team", "--json"], "")).code).toBe(0);
    expect((await w.page(slugs[1])).card_gate).toHaveLength(1);
  });
}, 60_000);

test("a real list without unreadable decisions closes normally", async () => {
  const w = await world();
  const slugs = [await page(w, "/w/first.html"), await page(w, "/w/second.html")];
  await cli(w, async (publish) => {
    const result = await publish(["set", "-", "--team", "--json"], slugs.join("\n"));
    expect([result.code, result.out.trim().split("\n").map((line) => JSON.parse(line).result)]).toEqual([0, ["closed", "closed"]]);
    for (const slug of slugs) {
      expect((await w.serve(slug)).status).toBe(403);
      expect(await w.opens(w.mate, slug)).toBe(true);
    }
  });
}, 60_000);

for (const status of ["pending", "answered"] as const) {
  test(`an unrelated ${status} private teammate decision does not block an indexed list`, async () => {
    const w = await world();
    const slugs = [await page(w, "/w/first.html"), await page(w, "/w/second.html")];
    await w.t.run(async (ctx) => {
      const conversation_id = await ctx.db.insert("conversations", { user_id: w.mate, team_id: w.team, session_id: "unrelated-private-decision", started_at: 1, updated_at: 1, message_count: 0, is_private: true });
      await ctx.db.insert("session_decisions", { conversation_id, session_id: "unrelated-private-decision", user_id: w.mate, asked_user_ids: [w.mate], team_id: w.team, question: "Which?", options: OPTIONS, blocking: true, status, created_at: 1 });
    });
    await cli(w, async (publish) => {
      const result = await publish(["set", "-", "--team", "--json"], slugs.join("\n"));
      expect(result.code).toBe(0);
      expect(result.out.trim().split("\n").map((line) => JSON.parse(line).result)).toEqual(["closed", "closed"]);
      for (const slug of slugs) {
        expect((await w.serve(slug)).status).toBe(403);
        expect(await w.opens(w.mate, slug)).toBe(true);
      }
    });
  }, 60_000);
}

test("an index still being prepared changes nothing and asks the real CLI caller to retry the list", async () => {
  const w = await world();
  const slugs = [await page(w, "/w/first.html"), await page(w, "/w/second.html")];
  let writes = 0;
  await cli(w, async (publish) => {
    const before = await Promise.all(slugs.map(w.page));
    const result = await publish(["set", "-", "--team", "--json"], slugs.join("\n"));
    expect(result.code).toBe(1);
    expect(result.out.trim().split("\n").map((line) => JSON.parse(line).result)).toEqual(["index_preparing", "index_preparing"]);
    expect(result.err).toContain("Retry this list later");
    expect(result.err).not.toContain("one by one");
    expect(result.err).not.toContain("--public");
    expect(await Promise.all(slugs.map(w.page))).toEqual(before);
    expect(writes).toBe(0);
    await finishPageIndex(w);
    const retry = await publish(["set", "-", "--team", "--json"], slugs.join("\n"));
    expect(retry.code).toBe(0);
    expect(retry.out.trim().split("\n").map((line) => JSON.parse(line).result)).toEqual(["closed", "closed"]);
    expect(writes).toBe(2);
    for (const slug of slugs) expect((await w.serve(slug)).status).toBe(403);
  }, async () => { writes++; }, false);
}, 60_000);

for (const mixed of [false, true]) {
  test(`a real list leaves a pre-existing gate alone${mixed ? " while closing an open page" : ", including on a retry"}`, async () => {
    const w = await world();
    const { slug } = await w.card("team");
    const conversation_id = await w.session("personal");
    // A legacy reference whose readers were never added to the page's existing gate.
    await w.t.run((ctx) => ctx.db.insert("session_decisions", { conversation_id, session_id: "shared-closed-page", user_id: w.owner, asked_user_ids: [w.owner], question: "Which?", options: [{ ...OPTIONS[0], page_slug: slug }, OPTIONS[1]], blocking: true, status: "pending", created_at: 1 }));
    const open = mixed ? await page(w, "/w/still-open.html") : null;
    let writes = 0;
    await cli(w, async (publish) => {
      const before = await w.page(slug);
      for (const input of [slug, JSON.stringify({ slug, result: "closed" })]) {
        const result = await publish(["set", "-", "--team", "--json"], open ? `${input}\n${open}\n` : input);
        const rows = result.out.trim().split("\n").map((line) => JSON.parse(line));
        expect(rows.find((row) => row.slug === slug).result).toBe("already_closed");
        expect(result.code).toBe(0);
        expect(result.err).not.toContain("--public");
        expect(result.err).not.toContain("its readers may no longer get in");
        expect(await w.page(slug)).toEqual(before);
        if (open) expect((await w.serve(open)).status).toBe(403);
      }
      expect(writes).toBe(mixed ? 1 : 0);
      expect((await w.serve(slug)).status).toBe(403);
    }, async () => { writes++; });
  }, 60_000);
}

test("a real list preserves a personal page used by a direct share from another account", async () => {
  const w = await world();
  const session = await w.session("personal");
  const { slug } = await w.publish(session, { access: undefined });
  await w.askedBefore(session, { report_slug: slug });
  await w.t.run(async (ctx) => {
    const conversation_id = await ctx.db.insert("conversations", { user_id: w.mate, session_id: "direct-test-session", started_at: 1, updated_at: 1, message_count: 0, status: "active", is_private: true });
    await ctx.db.insert("session_decisions", { conversation_id, session_id: "direct-test-session", user_id: w.mate, asked_user_ids: [w.owner, w.mate], question: "Which?", report_slug: slug, options: OPTIONS, blocking: true, status: "pending", created_at: 1 });
  });
  await cli(w, async (publish) => {
    const result = await publish(["set", "-", "--team", "--json"], slug);
    expect([result.code, JSON.parse(result.out).result]).toEqual([0, "shown_elsewhere"]);
    expect((await w.page(slug)).card_gate).toBeUndefined();
    expect((await w.serve(slug)).status).toBe(200);
  });
}, 60_000);


test("a real list preserves a personal option page readable through legacy session co-ownership", async () => {
  const w = await world();
  const session = await w.session("personal");
  const { slug } = await w.publish(session, { access: undefined });
  await w.askedBefore(session, { report_slug: slug });
  const card = await w.t.run(async (ctx) => {
    const conversation_id = await ctx.db.insert("conversations", { user_id: w.mate, owner_user_id: w.owner, session_id: "co-owned-test-session", started_at: 1, updated_at: 1, message_count: 0, status: "active", is_private: true });
    return ctx.db.insert("session_decisions", { conversation_id, session_id: "co-owned-test-session", user_id: w.mate, asked_user_ids: [w.mate], question: "Which?", options: [{ ...OPTIONS[0], page_slug: slug }, OPTIONS[1]], blocking: true, status: "pending", created_at: 1 });
  });
  expect(await w.t.run(async (ctx) => userMayRead(ctx, w.owner, (await ctx.db.get(card))!))).toBe(true);
  // The row predates reference indexing and has neither an inbox row nor a canonical session-owner row.
  await cli(w, async (publish) => {
    const result = await publish(["set", "-", "--team", "--json"], slug);
    expect([result.code, JSON.parse(result.out).result]).toEqual([0, "shown_elsewhere"]);
    expect((await w.page(slug)).card_gate).toBeUndefined();
    expect((await w.serve(slug)).status).toBe(200);
  });
}, 60_000);


for (const kind of ["readable", "private-team", "private-other-team"] as const) {
  test(`a late ${kind} reference leaves the page open inside the real closing transaction`, async () => {
    const w = await world();
    const slug = await page(w, "/w/late-reference.html");
    let added = false;
    await cli(w, async (publish) => {
      const preflight = await w.post("/cli/artifacts/audience", { slug, audience: "team", from_list: true, dry_run: true });
      expect(preflight.body.result).toBe("would_close");
      expect(preflight.body.decisions).toHaveLength(1);
      const result = await publish(["set", "-", "--team", "--json"], slug);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.out)).toEqual({ slug, result: "not_known", note: "This page was not closed. Close pages one by one by name." });
      expect((await w.page(slug)).card_gate).toBeUndefined();
      expect((await w.serve(slug)).status).toBe(200);
    }, async () => {
      if (added) return;
      added = true;
      await w.t.run(async (ctx) => {
        const conversation_id = await ctx.db.insert("conversations", { user_id: w.mate, session_id: "late-reference", started_at: 1, updated_at: 1, message_count: 0, is_private: true, ...(kind === "private-team" ? { team_id: w.team } : kind === "private-other-team" ? { team_id: w.other } : {}) });
        const id = await makeDecisionPageReferencesDb(ctx.db, ctx.db).insert("session_decisions", { conversation_id, user_id: w.mate, asked_user_ids: kind === "readable" ? [w.owner, w.outsider] : [w.mate, w.outsider], session_id: "late-reference", question: "Which?", options: [{ ...OPTIONS[0], page_slug: slug }, OPTIONS[1]], blocking: true, status: "pending", created_at: 1, ...(kind === "private-team" ? { team_id: w.team } : kind === "private-other-team" ? { team_id: w.other } : {}) });
        expect(await userMayRead(ctx, w.owner, (await ctx.db.get(id))!)).toBe(kind === "readable");
      });
    });
    expect(added).toBe(true);
  }, 60_000);
}


for (const cleanup of ["drop", "delete"] as const) {
  test(`a cross-workspace unreadable reference holds the whole list until ${cleanup} removes it`, async () => {
    const w = await world();
    const slugs = [await page(w, "/w/held.html"), await page(w, "/w/eligible.html")];
    const ref = await w.t.run(async (ctx) => {
      const conversation_id = await ctx.db.insert("conversations", { user_id: w.outsider, team_id: w.other, session_id: "private-reference", started_at: 1, updated_at: 1, message_count: 0, is_private: true });
      return makeDecisionPageReferencesDb(ctx.db, ctx.db).insert("session_decisions", { conversation_id, user_id: w.outsider, asked_user_ids: [w.outsider], team_id: w.other, session_id: "private-reference", question: "Which?", options: [{ ...OPTIONS[0], page_slug: slugs[0] }, OPTIONS[1]], blocking: true, status: "pending", created_at: 1 });
    });
    await cli(w, async (publish) => {
      const held = await publish(["set", "-", "--team", "--json"], slugs.join("\n"));
      expect(held.code).toBe(1);
      expect(held.out.trim().split("\n").map((s) => JSON.parse(s).result)).toEqual(["not_known", "not_known"]);
      for (const slug of slugs) expect((await w.serve(slug)).status).toBe(200);
      await w.t.run(async (ctx) => {
        const db = makeDecisionPageReferencesDb(ctx.db, ctx.db);
        if (cleanup === "drop") await db.patch(ref, { options: OPTIONS });
        else await db.delete(ref);
      });
      const closed = await publish(["set", "-", "--team", "--json"], slugs.join("\n"));
      expect(closed.code).toBe(0);
      expect(closed.out.trim().split("\n").map((s) => JSON.parse(s).result)).toEqual(["closed", "closed"]);
      for (const slug of slugs) expect((await w.serve(slug)).status).toBe(403);
    });
  }, 60_000);
}
