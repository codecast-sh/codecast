// The real CLI against the Convex HTTP routes, with the shared in-memory backend.
import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { userMayRead } from "./lib/decisionAccess";
import { finishPageIndex } from "./pagesShown.testkit";
import { OPTIONS, type World, world } from "./cardPages.testkit";

async function cli(w: World, run: (publish: (args: string[], input: string) => Promise<{ code: number; out: string; err: string }>) => Promise<void>) {
  await finishPageIndex(w);
  const home = mkdtempSync(join(tmpdir(), "pages-shown-cli-"));
  const config = join(home, ".codecast");
  mkdirSync(config);
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const part of req) body += part;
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
