// A world for the watched pull request tests (convex-test, the real schema): two people with a session each, and
// helpers that speak as a person's machine does.
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

export const REPO = "acme/widgets";
export const TOKENS = { ada: "ada-token", bo: "bo-token" } as const;
export type Person = keyof typeof TOKENS;

/** A look's time as the suites write it (a small number, later = newer) becomes how long ago the machine says it looked, as it sends it. */
export const agoOf = (report: any) => {
  if (!report || typeof report.read_at !== "number") return report;
  const { read_at, ...rest } = report;
  return { ...rest, read_ago_ms: 10_000 - read_at };
};

export const read = (over: Record<string, unknown> = {}) => ({
  title: "Fix the retry path", state: "open" as const, draft: false, head_ref: "fix/retry", base_ref: "main", head_sha: "a".repeat(40),
  mergeable: true, mergeable_state: "clean", review_decision: "review_required", author_login: "carol", author_id: "300",
  created_at: 1_000, updated_at: 2_000, checks: [{ name: "build", status: "completed", conclusion: "success", updated_at: 2_000 }], ...over,
});

export const note = (id: number, over: Record<string, unknown> = {}) => ({
  kind: "comment" as const, github_id: id, created_at: 10_000 + id, author_login: "dave", author_id: "400", author_type: "User",
  author_association: "MEMBER", body: `please look at ${id}`, html_url: `https://github.com/${REPO}/pull/7#issuecomment-${id}`, ...over,
});

export async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const now = Date.now();
    const person = async (name: string, token: string, shortId: string, github: string) => {
      const user_id = await ctx.db.insert("users", { name, github_username: github, github_id: `${github.length}00` });
      await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(token), name: "cli", created_at: now, last_used_at: now });
      const conversation = await ctx.db.insert("conversations", {
        user_id, agent_type: "claude_code", session_id: `${shortId}-s`, short_id: shortId,
        started_at: now, updated_at: now, message_count: 1, is_private: true, status: "active",
      });
      // Two machines of the person's own, so a report can come from either (lib/watchedMachines).
      for (const machine of ["laptop", "desktop"]) await ctx.db.insert("devices", { user_id, device_id: `${name.toLowerCase()}-${machine}`, label: machine, platform: "linux", last_seen: now });
      return { user_id, conversation };
    };
    return { ada: await person("Ada", TOKENS.ada, "jx7ada", "ada"), bo: await person("Bo", TOKENS.bo, "jx7bo", "bo") };
  });
  const who = (p: Person) => ({ api_token: TOKENS[p] });
  const on = (p: Person, over: Record<string, unknown> = {}) =>
    t.mutation(api.prShepherd.watch, { ...who(p), action: "on", repository: REPO, number: 7, session: p === "ada" ? "jx7ada" : "jx7bo", read: read(), notes: [], read_ago_ms: 5_000, ...agoOf(over) } as any);
  /** A machine of the person's: `ada-laptop`. Its id goes in with the reports, as the daemon sends it. */
  const machine = (p: Person, name: "laptop" | "desktop" = "laptop") => `${p}-${name}`;
  const looks = (p: Person, reports: unknown[], device?: string) => t.mutation(api.prShepherd.watchLooks, { ...who(p), ...(device ? { device_id: device } : {}), reports: reports.map(agoOf) } as any);
  const rows = (): Promise<any[]> => t.run((ctx: any) => ctx.db.query("watched_pull_requests").collect());
  const row = async (p: Person) => (await rows()).find((r) => String(r.user_id) === String(ids[p].user_id));
  const look = async (p: Person, over: Record<string, unknown> = {}, device?: string) => {
    const id = (await row(p))._id as Id<"watched_pull_requests">;
    return looks(p, [{ id, read_at: 6_000, read: read(), notes: [], ...over }], device);
  };
  const device = (p: Person, name: "laptop" | "desktop" = "laptop") => t.run((ctx: any) => ctx.db.query("devices").collect().then((all: any[]) => all.find((d) => d.device_id === machine(p, name))));
  // The first wait of a wake chain has run its course: let the chain fire, as the scheduler would after its 30 seconds.
  const settle = async (p: Person) => {
    const r = await row(p);
    if (!r?.shepherd_pending_reasons?.length || r.shepherd_wake_chain_until == null) return;
    await t.mutation(internal.prShepherd.wake, { pr_id: r._id, reason: r.shepherd_pending_reasons[0], attempt: 1, chain: r.shepherd_wake_chain_until });
  };
  const trigger = async (p: Person) => t.run((ctx: any) => ctx.db.query("agent_tasks").collect().then((all: any[]) => all.find((x) => String(x.originating_conversation_id) === String(ids[p].conversation))));
  return { t, ids, who, on, looks, look, rows, row, settle, trigger, machine, device };
}

/** The App begins to serve the repository: a team ada belongs to, and a pull_requests row made as the webhook makes it. */
export async function appServes(w: Awaited<ReturnType<typeof world>>, over: Record<string, unknown> = {}) {
  const team = await w.t.run(async (ctx: any) => {
    const id = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: w.ids.ada.user_id, team_id: id, role: "member", joined_at: 1 });
    return id;
  });
  const pr = await w.t.mutation(internal.pull_requests.create, {
    team_id: team, github_pr_id: 700, repository: REPO, number: 7, title: "Fix the retry path", body: "", state: "open",
    author_github_username: "carol", linked_session_ids: [], ...over,
  } as any);
  return { team, pr };
}

/** A webhook delivery for an ordinary comment, handled as the sweep does. */
export async function pageCommentWebhook(w: Awaited<ReturnType<typeof world>>, id: number, over: Record<string, unknown> = {}) {
  await w.t.run((ctx: any) => ctx.db.insert("github_webhook_events", {
    delivery_id: `d${id}`, event_type: "issue_comment", action: "created", processed: false, created_at: Date.now(),
    payload: JSON.stringify({
      action: "created", repository: { full_name: REPO }, issue: { number: 7, pull_request: {} },
      comment: { id, body: `please look at ${id}`, html_url: `https://github.com/${REPO}/pull/7#issuecomment-${id}`, created_at: new Date(10_000 + id).toISOString(), updated_at: new Date(10_000 + id).toISOString(), user: { login: "dave", id: 400, type: "User" }, author_association: "MEMBER", ...over },
    }),
  }));
  await w.t.mutation(internal.githubWebhooks.processCommentWebhooks, { limit: 10 });
}
