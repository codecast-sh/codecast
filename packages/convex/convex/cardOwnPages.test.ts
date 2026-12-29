// A card opens only its own account's pages (lib/decisionAccess cardFilesPage): each page must belong to the account
// that named it on the card, the card's own or, for a run that asked through another account's session, the run's.
// Runs the routes and queries the app uses, under convex-test.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { passwordHash } from "./lib/artifactGates";
import { sessionArtifacts } from "./lib/sessionMedia";

setDefaultTimeout(120_000);

type User = Id<"users">;
const TITLE = "Paint samples";
const OPTIONS = [{ label: "Blue", description: "calm" }, { label: "Green", description: "fresh" }];

async function world() {
  const t = convexTest(schema, allModules);
  const user = (name: string) => t.run(async (ctx: any) => {
    const id: User = await ctx.db.insert("users", { name, email: `${name.toLowerCase()}@example.test` });
    await ctx.db.insert("api_tokens", { user_id: id, token_hash: await hashToken(`${name}_token`), name: "cli", created_at: 1, last_used_at: 1 });
    return id;
  });
  const [olive, milo, reader] = [await user("Olive"), await user("Milo"), await user("Rae")];
  let n = 0;
  const session = (user_id: User) => t.run((ctx: any): Promise<Id<"conversations">> => ctx.db.insert("conversations", {
    user_id, session_id: `session-${++n}`, title: "Paint", agent_type: "claude_code", status: "active", started_at: 1, updated_at: 1, message_count: 1, is_private: true,
  }));
  /** A page of `user_id`, behind a password unless told otherwise. */
  const page = async (user_id: User, slug: string, extra: Record<string, unknown> = {}) => {
    const password_hash = await passwordHash("samples", slug);
    await t.run(async (ctx: any) => ctx.db.insert("artifacts", {
      slug, user_id, title: TITLE, storage_id: await ctx.storage.store(new Blob(["<h1>Two swatches</h1>"], { type: "text/html" })),
      size: 21, version: 1, owner_key: `${slug}-owner`, password_hash, created_at: 1, updated_at: 1, ...extra,
    }));
    return slug;
  };
  const post = async (path: string, who: string, body: Record<string, unknown>) => {
    const res = await t.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: presentToken(`${who}_token`), ...body }) });
    return (await res.json()) as any;
  };
  const ask = async (who: string, conv: Id<"conversations">, extra: Record<string, unknown>) => {
    const out = await post("/cli/decide", who, { session_id: String(conv), question: "Which paint?", options: OPTIONS, blocking: true, ...extra });
    expect(out.error).toBeUndefined();
    await t.run((ctx: any) => ctx.db.patch(out.id, { asked_user_ids: [reader] }));
    return out.id as Id<"session_decisions">;
  };
  const as = (u: User) => t.withIdentity({ subject: `${u}|s` });
  /** Whether the app opens the page for this person through the card: the key, the embed, the discussion and the page itself. */
  const opens = async (u: User, slug: string, decision: Id<"session_decisions">) => {
    const key = await as(u).query(api.artifacts.ownerUnlock, { slug, decision });
    const [embed] = (await as(u).query(api.artifacts.embedInfo, { pages: [{ slug, decision }] })) as any[];
    const talk = await as(u).query(api.artifacts.discussionForApp, { slug, decision });
    expect([!!embed.locked, !talk]).toEqual([!key, !key]);
    if (!key) {
      expect(embed.title).toBeUndefined();
      return false;
    }
    const res = await t.fetch(`/cli/a/${slug}?${new URLSearchParams(Object.entries(key).filter(([k, v]) => ["k", "e", "m"].includes(k) && v) as any)}`, { method: "GET" });
    expect([res.status, (await res.text()).includes("Two swatches")]).toEqual([200, true]);
    return true;
  };
  /** Milo's machine runs a flow that Olive's session started. */
  const run = (user_id: User, spawner: Id<"conversations">) => t.run((ctx: any): Promise<Id<"workflow_runs">> => ctx.db.insert("workflow_runs", {
    user_id, spawner_conversation_id: spawner, status: "running", node_statuses: [], created_at: 1, updated_at: 1,
  }));
  /** A task in a team project whose lead role speaks from the session `standing`, Olive's; Milo is a plain member. */
  const leadTask = (standing: Id<"conversations">) => t.run(async (ctx: any): Promise<string> => {
    const at = { created_at: 1, updated_at: 1 };
    const team = await ctx.db.insert("teams", { name: "Studio", invite_code: "STUDIO12", created_at: 1 });
    for (const user_id of [olive, milo]) await ctx.db.insert("team_memberships", { user_id, team_id: team, role: "member", joined_at: 1 });
    const project = await ctx.db.insert("projects", { user_id: olive, team_id: team, workspace: `team:${team}`, title: "Paint", status: "active", ...at });
    const role = await ctx.db.insert("org_roles", {
      short_id: "or-1", scope_type: "team", team_id: team, host_user_id: olive, name: "Paint lead", handle: "paint",
      scope: { project_ids: [project], plan_ids: [] }, reports_to: { kind: "user", user_id: olive }, status: "active", created_by: olive, ...at,
    });
    const anchor = await ctx.db.insert("anchors", { scope_type: "team", team_id: team, bot_user_id: olive, host_user_id: olive, conversation_id: standing, name: "Paint lead", status: "active", org_role_id: role, created_at: 1 });
    await ctx.db.patch(role, { anchor_id: anchor });
    await ctx.db.insert("tasks", { user_id: olive, team_id: team, workspace: `team:${team}`, project_id: project, short_id: "ct-1", title: "Pick a colour", task_type: "task", status: "open", priority: "medium", source: "human", ...at });
    return "ct-1";
  });
  return { t, olive, milo, reader, session, page, post, ask, opens, run, leadTask };
}

describe("a card opens only its own account's pages", () => {
  test("the owner's card opens the report and an option's page for its readers", async () => {
    const w = await world();
    const conv = await w.session(w.olive);
    const [report, option] = [await w.page(w.olive, "report01"), await w.page(w.olive, "option01")];
    const card = await w.ask("Olive", conv, { report_slug: report, options: [{ ...OPTIONS[0], page_slug: option }, OPTIONS[1]] });
    for (const slug of [report, option]) {
      expect(await w.opens(w.reader, slug, card)).toBe(true);
      expect(await w.opens(w.olive, slug, card)).toBe(true);
      expect(await w.opens(w.milo, slug, card)).toBe(false);
    }
  });

  test("an email page follows the same rule", async () => {
    const w = await world();
    const slug = await w.page(w.olive, "email001", { password_hash: undefined, email_gate: true });
    expect(await w.opens(w.reader, slug, await w.ask("Olive", await w.session(w.olive), { report_slug: slug }))).toBe(true);
    expect(await w.opens(w.reader, slug, await w.ask("Milo", await w.session(w.milo), { report_slug: slug }))).toBe(false);
  });

  test("another account's card opens nothing, as a report, as an option's page, or after an edit", async () => {
    const w = await world();
    const conv = await w.session(w.milo);
    const slug = await w.page(w.olive, "report01");
    const asReport = await w.ask("Milo", conv, { report_slug: slug });
    const asOption = await w.ask("Milo", conv, { question: "Which one?", options: [{ ...OPTIONS[0], page_slug: slug }, OPTIONS[1]] });
    const edited = await w.ask("Milo", conv, { question: "And the trim?" });
    expect((await w.post("/cli/decide", "Milo", { action: "edit", decision_id: String(edited), report_slug: slug })).error).toBeUndefined();
    for (const card of [asReport, asOption, edited]) for (const u of [w.milo, w.reader]) expect(await w.opens(u, slug, card)).toBe(false);
  });

  test("a run's card asked from another account's machine opens the pages of the run's own account", async () => {
    const w = await world();
    const conv = await w.session(w.olive);
    const [theirs, own] = [await w.page(w.milo, "runpage1"), await w.page(w.olive, "report01")];
    const options = [{ ...OPTIONS[0], page_slug: own }, OPTIONS[1]];
    const card = await w.ask("Milo", conv, { workflow_run_id: await w.run(w.milo, conv), report_slug: theirs, options });
    const open = async () => [await w.opens(w.reader, theirs, card), await w.opens(w.reader, own, card), await w.opens(w.milo, own, card)];
    expect(await open()).toEqual([true, false, false]);
    // An edit by the session's account changes neither, and vouches only for the pages it brings itself.
    const edit = async (body: Record<string, unknown>) => expect((await w.post("/cli/decide", "Olive", { action: "edit", decision_id: String(card), ...body })).error).toBeUndefined();
    await edit({ question: "Which paint, then?" });
    expect(await open()).toEqual([true, false, false]);
    const [hers, his] = [await w.page(w.olive, "option02"), await w.page(w.milo, "runpage2")];
    await edit({ options: [{ ...OPTIONS[0], page_slug: hers }, { ...OPTIONS[1], page_slug: his }] });
    expect([await w.opens(w.reader, theirs, card), await w.opens(w.reader, hers, card), await w.opens(w.reader, his, card)]).toEqual([true, true, false]);
  });

  test("a run that asks through the project lead's session opens only its own account's pages", async () => {
    const w = await world();
    const conv = await w.session(w.olive);
    const slug = await w.page(w.olive, "report01");
    const task = await w.leadTask(conv);
    const created = await w.post("/cli/workflow-runs/create", "Milo", { workflow_name: "change", task_id: task });
    const run = await w.t.run((ctx: any) => ctx.db.query("workflow_runs").first());
    expect([created.error, String(run.user_id), String(run.spawner_conversation_id)]).toEqual([undefined, String(w.milo), String(conv)]);
    const card = await w.ask("Milo", conv, { workflow_run_id: run._id, report_slug: slug });
    for (const u of [w.milo, w.reader]) expect(await w.opens(u, slug, card)).toBe(false);
  });

  test("naming a run on a card of one's own opens nothing of the run's account", async () => {
    const w = await world();
    const conv = await w.session(w.olive);
    const slug = await w.page(w.milo, "runpage1");
    const run = await w.run(w.milo, conv);
    await expect(w.ask("Olive", conv, { workflow_run_id: run, report_slug: slug })).rejects.toThrow(/not your run/);
    // A card that already names one opens nothing either.
    const card = await w.ask("Olive", conv, { report_slug: slug });
    await w.t.run((ctx: any) => ctx.db.patch(card, { workflow_run_id: run }));
    expect(await w.opens(w.reader, slug, card)).toBe(false);
  });

  test("a linked locked page gives its title only through its own account's session", async () => {
    const w = await world();
    await w.page(w.olive, "report01");
    await w.page(w.olive, "openpage", { password_hash: undefined });
    const titles = async (who: User) => {
      const conv = await w.session(who);
      return await w.t.run(async (ctx: any) => {
        await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: "The first one: https://codecast.sh/a/report01\n\nThe second one: https://codecast.sh/a/openpage", timestamp: 5 });
        return (await sessionArtifacts(ctx, conv, { since: 0, until: 10, max: 5 })).map((a) => (a as any).title === TITLE);
      });
    };
    expect(await titles(w.olive)).toEqual([true, true]);
    expect(await titles(w.milo)).toEqual([false, true]);
  });
});
