import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { presentToken } from "@platform/auth/convex";

setDefaultTimeout(30_000);

const RAW = "agent_infra_clisecret";
const BRIEF = [
  "Infra: watching deploys",
  "Status: steady",
  "",
  "## Where it stands",
  "- Deploys: the gated pusher holds; one retry a day. (2026-11-15)",
  "- Sync: the replay backlog is down to zero after the index fix landed this week and stayed there. (2026-11-16)",
  "",
  "## Rules learned",
  "- Deploy only from a fresh tree. Learned from: an outage. (2026-07-15)",
].join("\n");
const REWRITE = "Infra: all green\nStatus: quiet\n\n## Rules learned\n- Deploy only from a fresh tree. Learned from: an outage. (2026-07-15)";

const backends: any[] = [];
afterEach(async () => { for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {}); });

async function world() {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const riley = await ctx.db.insert("users", { name: "Riley" } as any);
    await ctx.db.insert("api_tokens", { user_id: riley, token_hash: await hashToken(RAW), name: "mac", created_at: now, last_used_at: now } as any);
    const brief = await ctx.db.insert("docs", { user_id: riley, title: "Brief: Infra", content: BRIEF, doc_type: "brief", source: "agent", created_at: now, updated_at: now } as any);
    const role = await ctx.db.insert("org_roles", { name: "Infra", handle: "infra", host_user_id: riley, scope_user_id: riley, scope: { project_ids: [], plan_ids: [] }, status: "active", brief_doc_id: brief, created_at: now, updated_at: now } as any);
    await ctx.db.insert("conversations", { user_id: riley, session_id: "sess-infra", standing_role_id: role, is_private: false } as any);
    return { riley, brief, role };
  });
  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await t.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: presentToken(RAW), role_id: ids.role, ...body }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const read = async () => (await post("/cli/brief/get", {})).body;
  const stored = async () => await t.run(async (ctx) => (await ctx.db.get(ids.brief))!.content as string);
  const edit = async (content: string, own: boolean) => post("/cli/brief/edit", { content, base: (await read()).brief_revision, ...(own ? { from_session: "sess-infra" } : {}) });
  return { post, read, stored, edit };
}

describe("a brief save that drops the role's standing lines", () => {
  test("the role's own rewrite without the section is refused, names the lines, and leaves the brief as it was", async () => {
    const w = await world();
    const r = await w.edit(REWRITE, true);
    expect(r.status).not.toBe(200);
    expect(r.body.error).toMatch(/no "## Where it stands" section, so it was not saved/);
    expect(r.body.error).toContain("these 2 lines");
    expect(r.body.error).toContain("- Deploys: the gated pusher holds; one retry a day.");
    expect(r.body.error).toContain("- Sync: the replay backlog is down to zero after the index fix landed this");
    expect(r.body.error).not.toContain("stayed there");
    expect(r.body.error).toContain('cast brief edit --old "<the line>" --new ""');
    expect(await w.stored()).toBe(BRIEF);
  });

  test("the role's own rewrite that keeps the section saves, even with a line retired", async () => {
    const w = await world();
    const kept = `${REWRITE}\n\n## Where it stands\n- Deploys: the gated pusher holds. (2026-11-17)`;
    const r = await w.edit(kept, true);
    expect(r.status).toBe(200);
    expect(await w.stored()).toBe(kept);
  });

  test("a person's rewrite without the section saves", async () => {
    const w = await world();
    const r = await w.edit(REWRITE, false);
    expect(r.status).toBe(200);
    expect(await w.stored()).toBe(REWRITE);
  });

  test("the --old/--new path keeping the section still saves", async () => {
    const w = await world();
    const brief = await w.read();
    const patched = String(brief.narrative).replace("- Deploys: the gated pusher holds; one retry a day. (2026-11-15)\n", "");
    expect(patched).not.toBe(brief.narrative);
    const r = await w.post("/cli/brief/edit", { content: patched, base: brief.brief_revision, from_session: "sess-infra" });
    expect(r.status).toBe(200);
    expect(await w.stored()).toBe(patched);
  });

  test("--old/--new retiring the last line keeps the heading and saves", async () => {
    const w = await world();
    const drop = async (line: string) => {
      const brief = await w.read();
      const patched = String(brief.narrative).replace(`${line}\n`, "");
      expect(patched).not.toBe(brief.narrative);
      return { patched, r: await w.post("/cli/brief/edit", { content: patched, base: brief.brief_revision, from_session: "sess-infra" }) };
    };
    expect((await drop("- Deploys: the gated pusher holds; one retry a day. (2026-11-15)")).r.status).toBe(200);
    const last = await drop("- Sync: the replay backlog is down to zero after the index fix landed this week and stayed there. (2026-11-16)");
    expect(last.r.status).toBe(200);
    expect(await w.stored()).toBe(last.patched);
    expect(last.patched).toContain("## Where it stands");
    expect(last.patched).not.toContain("- Sync:");
  });
});
