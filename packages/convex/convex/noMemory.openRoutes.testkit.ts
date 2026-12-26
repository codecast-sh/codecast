// The sweep behind noMemory.openRoutes.test.ts: every open route (lib/noMemoryRouteList.ts) is called with a body built
// from the route's own validator errors, as an ordinary agent that names a session without memory, and as a session
// without memory that names an ordinary one. What the route answers must not carry the other session's words.
import { ANA_TOKEN, finishBackends, seed } from "./originator.testkit";
import { CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";
import { OPEN_CLI_ROUTES } from "./lib/noMemoryRouteList";
import { seedWorkObjects, type Seeded } from "./noMemory.openRoutes.seeds.testkit";

/** Words planted in every place a session leaves some: a title, a summary, a message, a queued message, a goal, a doc. */
export const MARK_QUIET = "zqmarkquiet";
export const MARK_PLAIN = "zqmarkplain";

export type Direction = {
  name: string;
  /** The session that asks (its session uuid goes in the header). */
  caller: string;
  /** The words of the session the caller must not be told of. */
  forbidden: string;
  /** The session the body names (a fresh world's session of that key). */
  target: "quiet" | "plain";
};

export type Outcome = { path: string; status: number; kind: "reached" | "refused" | "unreached"; leaked: boolean; note: string; attempts: number; text?: string };
export type Person = { path: string; status: number; says: { quiet: boolean; plain: boolean }; note: string; answer: string };

export const openPostRoutes = () => OPEN_CLI_ROUTES.split(/\s+/).filter((r) => r.startsWith("/cli/") && !r.endsWith("*"));

export async function sweepWorld() {
  const w = await seed();
  const now = Date.now();
  const sessions: Record<string, { conv: string; session: string; short: string; marker: string }> = {};
  const ids: Record<string, string> = {};
  await w.t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: now, features: { org: true, chat: true } });
    await ctx.db.patch(w.ana, { active_team_id: team });
    await ctx.db.insert("team_memberships", { user_id: w.ana, team_id: team, role: "admin", joined_at: now });
    ids.teams = team;
    ids.users = w.ana;
    const project = await ctx.db.insert("projects", { user_id: w.ana, title: "Atlas", project_path: "/repo", created_at: now, updated_at: now, workspace: `user:${w.ana}` });
    ids.projects = project;
    const channel = await ctx.db.insert("chat_channels", { team_id: team, name: "general", created_by: w.ana, created_at: now, updated_at: now });
    ids.chat_channels = channel;
    // A row as it lies in the table: the one writer of each (which stamps and sends) is not what this seeds.
    const seedRow = (c: typeof ctx, table: "pending_messages" | "task_comments", row: any) => c.db.insert(table, row);
    let n = 0;
    const seeded: Seeded[] = [];
    for (const [key, marker, quiet] of [["quiet", MARK_QUIET, true], ["plain", MARK_PLAIN, false], ["caller", "zqmarkcaller", false], ["quietCaller", "zqmarkquietcaller", true]] as const) {
      n++;
      const session = `sess-${key}`;
      const conv = await ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id: session, title: `${marker} title`, subtitle: `${marker} subtitle`, idle_summary: `${marker} idle`, first_prompt: `${marker} first prompt`,
        started_at: now, updated_at: now, message_count: 2, is_private: true, status: "active", project_path: "/repo", cli_flags: "--interactive", project_id: project,
        ...(quiet ? { no_memory: true } : {}),
      });
      await ctx.db.patch(conv, { short_id: `jx${key.slice(0, 3)}${n}` });
      sessions[key] = { conv: String(conv), session, short: `jx${key.slice(0, 3)}${n}`, marker };
      await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: `${marker} user words`, timestamp: now - 2000, message_uuid: `mu-${key}` });
      await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: `${marker} assistant words`, timestamp: now - 1000, message_uuid: `ma-${key}` });
      await ctx.db.insert("session_insights", { conversation_id: conv, actor_user_id: w.ana, source: "idle", generated_at: now, summary: `${marker} summary`, timeline: [], outcome_type: "progress", themes: [] });
      await seedRow(ctx, "pending_messages", { conversation_id: conv, from_user_id: w.ana, content: `${marker} queued`, status: "pending", created_at: now, retry_count: 0 });
      const doc = await ctx.db.insert("docs", { user_id: w.ana, workspace: `user:${w.ana}`, conversation_id: conv, title: `${marker} doc`, content: `${marker} doc body`, doc_type: "note", source: "agent", created_at: now, updated_at: now });
      const task = await ctx.db.insert("tasks", {
        short_id: `ct-${900 + n}`, title: `Task ${n}`, status: "open", task_type: "task", priority: "medium", source: "agent", user_id: w.ana, workspace: `user:${w.ana}`,
        created_at: now - 10_000, updated_at: now, conversation_ids: [conv], created_from_conversation: conv, project_id: project,
      });
      await seedRow(ctx, "task_comments", { task_id: task, author: "agent", text: "a comment", comment_type: "note", created_at: now, conversation_id: conv });
      await ctx.db.insert("commits", { sha: String(n).repeat(40), message: `${marker} commit`, author_name: "A", author_email: "a@x", timestamp: now, files_changed: 1, insertions: 1, deletions: 0, conversation_id: conv, user_id: w.ana, repository: "o/r" });
      const pr = await ctx.db.insert("pull_requests", { team_id: team, github_pr_id: n, repository: "o/r", number: n, title: `Pull request ${n}`, body: `Body ${n}`, state: "open", linked_session_ids: [conv], created_at: now, updated_at: now });
      await ctx.db.insert("pull_request_sessions", { pull_request_id: pr, conversation_id: conv });
      await ctx.db.insert("chat_messages", { team_id: team, channel_id: channel, user_id: w.ana, content: `Chat words ${n}`, created_at: now, updated_at: now, conversation_id: conv, origin_session_id: session, ...(quiet ? {} : { origin_session_title: `${marker} title` }) });
      Object.assign(ids, { conversations: String(conv), docs: String(doc), tasks: String(task), pull_requests: String(pr) });
      seeded.push({ key, conv, marker, n });
      sessions[key] = { ...sessions[key], ...({ tables: { conversations: String(conv), docs: String(doc), tasks: String(task), pull_requests: String(pr) }, taskShort: `ct-${900 + n}` } as any) };
    }
    await seedWorkObjects(ctx, w, ids, team, project, seeded, now);
  });
  return { w, sessions, ids };
}

type SweepWorld = Awaited<ReturnType<typeof sweepWorld>>;
type Target = SweepWorld["sessions"][string] & { key: string; tables: Record<string, string>; taskShort: string };

const IDISH: Record<string, string> = {
  conversation_id: "conversations", session_id: "conversations", task_id: "tasks", doc_id: "docs", plan_id: "plans", project_id: "projects", channel_id: "chat_channels", pull_request_id: "pull_requests", team_id: "teams", user_id: "users",
};

const targetOf = (d: Direction, world: SweepWorld): Target => ({ ...(world.sessions[d.target] as any), key: d.target });

/** A first guess for a field by its name, for the target the call names. */
function guess(key: string, d: Direction, world: SweepWorld): unknown {
  const t = targetOf(d, world);
  if (/(session_ids|conversation_ids)$/.test(key)) return [t.session];
  if (/^(session|from_session|parent_session|spawner_session|handoff_from_session|session_ref|target_session)$/.test(key)) return t.session;
  if (key === "conversation_id" || key === "conversation") return t.conv;
  if (key === "session_id") return t.session;
  if (/^(short_id|task|task_ref|ref|id)$/.test(key)) return t.taskShort;
  if (key === "task_id") return t.tables.tasks;
  if (key === "doc_id") return t.tables.docs;
  if (/^(role|role_id|role_ref|handle)$/.test(key)) return world.ids[`role_${t.key}`];
  if (/^(proposal|proposal_id|proposal_ref)$/.test(key)) return world.ids[`proposal_${t.key}`];
  if (key === "trigger" || key === "trigger_id") return world.ids[`trigger_${t.key}`];
  if (/^(priority|priority_id)$/.test(key)) return world.ids[`priority_${t.key}`];
  if (key === "target" || key === "page" || key === "slug") return world.ids.page;
  if (/^(query|q|text|search|prompt|content|message|body|title|name)$/.test(key)) return "words"; // what every session's messages and docs hold, so a search finds them, and never the marker itself
  if (key === "limit") return 20;
  if (key === "since" || key === "until" || key === "now") return 0;
  if (/^(shas)$/.test(key)) return [String(1).repeat(40)];
  if (IDISH[key] && world.ids[IDISH[key]]) return world.ids[IDISH[key]];
  return "x";
}

/** The fix a validator error asks for: the body that answers it, or null when it names nothing the sweep can supply. */
function repair(body: Record<string, unknown>, error: string, d: Direction, world: SweepWorld): boolean {
  let m: RegExpMatchArray | null;
  if ((m = error.match(/Unexpected field `([^`]+)`/))) return m[1] in body && delete body[m[1]];
  if ((m = error.match(/Missing required field `([^`]+)`/))) { body[m[1]] = guess(m[1], d, world); return true; }
  const got = error.match(/, got `(.*)`$/)?.[1];
  const key = got === undefined ? undefined : Object.keys(body).find((k) => k !== "api_token" && (String(body[k]) === got || JSON.stringify(body[k]) === got));
  if (!key) return false;
  if ((m = error.match(/Expected ID for table "([^"]+)"/))) { const id = targetOf(d, world).tables[m[1]] ?? world.ids[m[1]]; if (!id) return delete body[key]; body[key] = id; return true; }
  if (/Expected `number`/.test(error)) body[key] = 5;
  else if (/Expected `boolean`/.test(error)) body[key] = false;
  else if (/Expected `Array`/.test(error)) body[key] = [];
  else if (/Expected `Object`/.test(error)) body[key] = {};
  else if (/Expected `string`/.test(error)) body[key] = String(body[key]);
  else return delete body[key];
  return true;
}

const KITCHEN_SINK = ["conversation_id", "session", "session_id", "session_ids", "short_id", "query", "limit", "channel_id", "project_id", "doc_id", "role_id", "target", "ref"];

/** What a route is asked when its own validator cannot tell the sweep: the fields that name the work object a session is tied to. */
const ROUTE_BODIES: Record<string, (t: Target, world: SweepWorld) => Record<string, unknown>> = {
  "/cli/priorities/show": (t, w) => ({ short_id: w.ids[`priority_${t.key}`] }),
  "/cli/org/proposal": (t, w) => ({ ref: w.ids[`proposal_${t.key}`], short_id: w.ids[`proposal_${t.key}`] }),
  "/cli/org/proposals": (_t, w) => ({ team_id: w.ids.teams }),
  "/cli/brief/get": (t, w) => ({ role_id: w.ids[`role_${t.key}`] }),
  "/cli/artifacts/state": (_t, w) => ({ target: w.ids.page }),
  "/cli/tasks/list": () => ({ project_id: undefined }),
};

/** One route as one direction, in a world of its own (a route that changes things cannot spoil the next): the last answer, and whether it carries the words the caller must not have. */
export async function reach(path: string, d: Direction): Promise<Outcome> {
  const world = await sweepWorld();
  try {
    const body: Record<string, unknown> = { api_token: ANA_TOKEN };
    for (const k of KITCHEN_SINK) body[k] = guess(k, d, world);
    Object.assign(body, ROUTE_BODIES[path]?.(targetOf(d, world), world));
    let status = 0;
    let text = "";
    let attempts = 0;
    let leaked = false;
    for (; attempts < 30; attempts++) {
      const res = await world.w.t.fetch(path, { method: "POST", headers: { "Content-Type": "application/json", ...(d.caller ? { [CALLER_SESSION_HEADER]: d.caller } : {}) }, body: JSON.stringify(body) }).catch((e: unknown) => new Response(String(e), { status: 599 }));
      status = res.status;
      text = await res.text();
      if (d.forbidden && text.includes(d.forbidden)) leaked = true;
      const error = /^\s*\{"error":"Validator error: (.*)"/.exec(text)?.[1]?.replace(/\\"/g, '"');
      if (!error || !repair(body, error, d, world)) break;
    }
    const kind = status === 403 && /no_memory/.test(text) ? "refused" : /Validator error|ArgumentValidation/.test(text) ? "unreached" : "reached";
    return { path, status, kind, leaked, note: text.slice(0, 120).replace(/\s+/g, " "), attempts: attempts + 1, ...(leaked ? { text } : {}), ...({ full: text } as object) } as Outcome;
  } finally {
    await finishBackends();
  }
}

/** The person's own call (no session header) naming each session in turn: which of the two sessions' markers it shows. A route is covered when both show and both calls answer 200. */
export async function personShows(path: string): Promise<Person> {
  const calls: Outcome[] = [];
  for (const target of ["quiet", "plain"] as const) calls.push(await reach(path, { name: `person names ${target}`, caller: "", forbidden: "", target }));
  const said = (marker: string) => calls.some((c) => ((c as any).full as string).includes(marker));
  return { path, status: calls.every((c) => c.status === 200) ? 200 : calls.find((c) => c.status !== 200)!.status, says: { quiet: said(MARK_QUIET), plain: said(MARK_PLAIN) }, note: calls[0].note, answer: String((calls[0] as any).full).slice(0, 6000) };
}

/** What each route keeps of the session's row, whoever asks: a word of the work object itself, never of the session. */
export const TITLE_ROWS: Record<string, string> = {
  "/cli/tasks/list": "Trigger",
  "/cli/priorities/list": "Priority",
  "/cli/priorities/show": "Priority",
  "/cli/priorities/history": "Priority",
  "/cli/org/proposals": "Proposal",
  "/cli/org/proposal": "Proposal",
  "/cli/brief/get": "Role",
  "/cli/artifacts/state": "k-",
};
