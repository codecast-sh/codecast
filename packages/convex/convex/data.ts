import { Id } from "./_generated/dataModel";
import { resolveTeamForPath, DirectoryMapping, isTeamMember, teamVisibleConvTeam } from "./privacy";
import { invalidScope, forbidden } from "./lib/auth";
import {
  accessStampFromDoc,
  authorizedFor,
  linkedConversationId,
  requireTeamMembership,
  workspaceKey,
  computeWorkspaceKey,
  resolveWorkspaceKey,
  parseWorkspaceKey,
  resolveSessionConversation,
  type WorkspaceKey,
} from "./lib/access";

type Workspace =
  | { type: "team"; teamId: Id<"teams"> }
  | { type: "personal"; userId: Id<"users"> };

type DataContextOpts = {
  userId: Id<"users">;
  project_path?: string;
  // false: project_path only picks the workspace (its directory mapping) and
  // reads see the whole workspace. A path is one machine's checkout, so a
  // listing narrowed by it hides every row filed from another checkout of the
  // same repo (ct-93798).
  narrowToProject?: boolean;
  workspace?: "personal" | "team";
  team_id?: Id<"teams">;
};

const SCOPED_TABLES = new Set([
  "tasks", "plans", "docs", "projects", "initiatives", "decisions", "patterns",
  // A published flow is the team's (flows.md FL2); the rest are their owner's.
  "workflows",
]);

export type DataContext = Awaited<ReturnType<typeof createDataContext>>;

// The workspace a CLI call named outright (`--team <name>` or `--team
// personal`), else whatever the caller derived (a session's team, the
// active team pointer, or nothing and let the directory rule decide).
export function explicitWorkspace(
  args: { workspace?: "personal" | "team"; team_id?: Id<"teams"> },
  derived: { workspace?: "team"; team_id?: Id<"teams"> },
): { workspace?: "personal" | "team"; team_id?: Id<"teams"> } {
  if (args.workspace === "personal") return { workspace: "personal" };
  if (args.workspace === "team" && args.team_id) return { workspace: "team", team_id: args.team_id };
  return derived;
}

// ── Scoped fetch: shared workspace query pattern ──────────────────────
// Merges user + team records, resolves effective team through conversations,
// and filters by workspace. Eliminates the duplicate 3-branch fetching logic
// that each webList was reimplementing independently.

type ScopedFetchOpts = {
  userId: Id<"users">;
  teamId?: Id<"teams">;
  workspace?: "personal" | "team" | "all";
  limit?: number;
  stripFields?: string[];
  /** Tasks only: read one status through the status indexes (by_user_status,
   *  by_team_status) instead of the newest rows, so a caller that needs every
   *  open row of a large workspace is not fed the newest N of every status. */
  status?: string;
  /** Tasks only: rows updated at or after this stamp, through the updated
   *  indexes (by_user_updated, by_team_updated), newest first. */
  updatedSince?: number;
};

// The row's ACCESS workspace key: the stored field when present, else the
// write-time compute against a pre-fetched conversation map (legacy rows
// minted before the backfill). Every list filter and the shipped-row stamp
// key on this ONE value — never on the raw team tag.
export function resolveWorkspaceKeyBatch(record: any, convMap: Map<string, any>): WorkspaceKey {
  if (typeof record.workspace === "string" && record.workspace) return record.workspace;
  const cid = linkedConversationId(record);
  const conv = cid ? convMap.get(cid) : undefined;
  return computeWorkspaceKey(record, conv ?? null);
}

/** The rows whose access key is this owner's workspace. Only a row from before the key was stored needs its session read. */
export async function rowsOfWorkspace<T>(ctx: { db: any }, owner: { userId: Id<"users">; teamId?: Id<"teams"> }, rows: T[]): Promise<T[]> {
  const key = workspaceKey(owner.teamId ? { type: "team", teamId: owner.teamId } : { type: "personal", userId: owner.userId });
  const convs = new Map<string, any>();
  for (const r of rows as any[]) {
    const cid = r.workspace ? undefined : linkedConversationId(r);
    if (cid && !convs.has(cid)) convs.set(cid, await ctx.db.get(cid as any));
  }
  return rows.filter((r) => resolveWorkspaceKeyBatch(r, convs) === key);
}

// The team a row's ACCESS key names, or undefined for personal / unknown
// variants. Kept for callers that still think in "effective team" terms; new
// code should compare workspace keys directly.
export function resolveEffectiveTeam(record: any, convMap: Map<string, any>): Id<"teams"> | undefined {
  const ws = parseWorkspaceKey(resolveWorkspaceKeyBatch(record, convMap));
  return ws?.type === "team" ? ws.teamId : undefined;
}

export async function scopedFetch(
  ctx: { db: any },
  table: string,
  opts: ScopedFetchOpts
): Promise<{ records: any[]; convMap: Map<string, any> }> {
  const { userId, workspace } = opts;
  // teamId is client-supplied. Only honor it if the caller actually belongs to
  // that team — otherwise a foreign team_id would read that team's records.
  if (workspace === "team" && !opts.teamId) {
    invalidScope("team_id is required for the team workspace");
  }
  if (opts.teamId) {
    await requireTeamMembership(ctx, userId, opts.teamId);
  }
  const teamId = opts.teamId;
  const fetchLimit = opts.limit;
  const strip = opts.stripFields;
  // Hard cap prevents unbounded iteration when callers omit a limit
  const hardCap = fetchLimit || 2000;

  let userRecords: any[] = [];
  let teamRecords: any[] = [];
  const heldKeys = new Set<string>([`user:${String(userId)}`]);

  // When stripFields is set, iterate with `for await` so only one full record
  // is in the V8 heap at a time — heavy fields are dropped before accumulating.
  const stripSet = strip ? new Set(strip) : null;
  // The index a read walks: the owner or team index by default; a status or
  // updated_at index when the caller asked for one slice of the tasks table,
  // and a status index for one slice of the plans table (plans have no
  // updated_at index), so a reader of the open plans is not bounded by how
  // many newer plans of any status exist.
  const slice = (table === "tasks" && (opts.status !== undefined || opts.updatedSince !== undefined)) || (table === "plans" && opts.status !== undefined)
    ? { status: opts.status, since: opts.updatedSince }
    : null;
  const byOwner = (field: "user_id" | "team_id", id: any) => {
    const q = ctx.db.query(table);
    if (!slice) return q.withIndex(`by_${field}`, (x: any) => x.eq(field, id)).order("desc");
    if (slice.status !== undefined) return q.withIndex(`by_${field === "user_id" ? "user" : "team"}_status`, (x: any) => x.eq(field, id).eq("status", slice.status)).order("desc");
    return q.withIndex(`by_${field === "user_id" ? "user" : "team"}_updated`, (x: any) => x.eq(field, id).gte("updated_at", slice.since)).order("desc");
  };
  const runQuery = async (q: any): Promise<any[]> => {
    if (stripSet) {
      const results: any[] = [];
      for await (const r of q) {
        const light: any = {};
        for (const k of Object.keys(r)) {
          if (!stripSet.has(k)) light[k] = r[k];
        }
        results.push(light);
        if (results.length >= hardCap) break;
      }
      return results;
    }
    return q.take(hardCap);
  };

  if (workspace === "personal") {
    userRecords = await runQuery(byOwner("user_id", userId));
  } else if (workspace === "all") {
    userRecords = await runQuery(byOwner("user_id", userId));
    const memberships = await ctx.db
      .query("team_memberships")
      .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
      .collect();
    for (const m of memberships) {
      heldKeys.add(`team:${String(m.team_id)}`);
      const teamRecs = await runQuery(byOwner("team_id", m.team_id));
      teamRecords.push(...teamRecs);
    }
  } else if (slice && workspace === "team" && teamId) {
    // A sliced read walks ONE index: every row keyed to a team carries that
    // team_id, so the owner index would only re-read the same rows (or
    // personal rows the key filter drops), and the read budget is what a
    // slice exists to protect.
    teamRecords = await runQuery(byOwner("team_id", teamId));
  } else {
    userRecords = await runQuery(byOwner("user_id", userId));
    if (teamId) {
      teamRecords = await runQuery(byOwner("team_id", teamId));
    }
  }

  // Merge + dedupe (user first, then team additions)
  const seen = new Set<string>();
  const all: any[] = [];
  for (const r of userRecords) { seen.add(String(r._id)); all.push(r); }
  for (const r of teamRecords) {
    if (!seen.has(String(r._id))) {
      seen.add(String(r._id));
      all.push(r);
    }
  }

  // Batch-resolve linked conversations — keep only the fields used by
  // resolveEffectiveTeam and common callers to avoid holding large blobs
  // (title_embedding, git_diff, git_diff_staged) that blow the 64MB limit.
  const convIds = new Set<string>();
  for (const r of all) {
    const cid = linkedConversationId(r);
    if (cid) convIds.add(cid);
  }
  const convMap = new Map<string, any>();
  for (const cid of convIds) {
    const conv = await ctx.db.get(cid as any);
    if (conv) convMap.set(cid, {
      team_id: conv.team_id,
      is_private: conv.is_private,
      auto_shared: conv.auto_shared,
      team_visibility: conv.team_visibility,
      git_root: conv.git_root,
      started_at: conv.started_at,
      project_path: conv.project_path,
    });
  }

  // Filter by effective team. Workspace boundaries are strict: a team view
  // returns ONLY records whose effective team is that team, and the personal
  // view returns ONLY records with no effective team. A teamless record lives
  // in its owner's personal workspace and nowhere else — it must never follow
  // the user into a team space (that was the "personal task shows up in the
  // Union team view" leak).
  // One equality against the viewer's workspace key. Boundaries are strict: a
  // team view returns ONLY rows keyed to that team, the personal view ONLY
  // rows keyed to the viewer. A personal row never follows the user into a
  // team space, and one team's rows never appear in another's.
  let records: any[];
  if (workspace === "all") {
    records = all.filter(r => authorizedFor(
      accessStampFromDoc(table, { ...r, workspace: resolveWorkspaceKeyBatch(r, convMap) }),
      String(userId),
      heldKeys,
    ));
  } else if ((workspace === "team" || !workspace) && teamId) {
    const key = workspaceKey({ type: "team", teamId });
    records = all.filter(r => resolveWorkspaceKeyBatch(r, convMap) === key);
  } else if (workspace === "personal") {
    const key = workspaceKey({ type: "personal", userId });
    records = all.filter(r => resolveWorkspaceKeyBatch(r, convMap) === key);
  } else {
    records = all;
  }

  stampEffectiveTeam(records, convMap);
  return { records, convMap };
}

// Normalize workspace truth onto rows we ship to clients: `workspace` becomes
// the resolved ACCESS key and team_id the team that key names (undefined for
// personal). Client-side workspace filters and the docs crawl's absent-prune
// key on these, so shipping the resolved values keeps every layer — server
// filter, client filter, prune scope — agreeing on one value. Mutates in
// place (rows are per-request copies, same as enrichTasks).
export function stampEffectiveTeam(records: any[], convMap: Map<string, any>): void {
  for (const r of records) {
    const key = resolveWorkspaceKeyBatch(r, convMap);
    r.workspace = key;
    const ws = parseWorkspaceKey(key);
    r.team_id = ws?.type === "team" ? ws.teamId : undefined;
  }
}

export function scopeByProject<T extends Record<string, any>>(
  items: T[],
  projectPath?: string | null
): T[] {
  if (!projectPath) return items;
  return items.filter(item => !item.project_path || pathIsWithin(item.project_path, projectPath) || (item.git_root && pathIsWithin(item.git_root, projectPath)));
}

/**
 * Whether `candidate` is `root` or a path under it. The separator boundary
 * matters: a bare prefix test made /repo/codecast match /repo/codecast-web.
 */
export function pathIsWithin(candidate: string, root: string): boolean {
  const base = root.length > 1 ? root.replace(/\/+$/, "") : root;
  if (!base) return true;
  return candidate === base || candidate.startsWith(base.endsWith("/") ? base : base + "/");
}

/**
 * The data context for a work write from the CLI, and the session it came
 * from. The workspace the caller named wins; else the team of the calling
 * session when that session is team visible (a private session's team_id is
 * routing, and copying it would make the row readable by the whole team);
 * else the directory rule. An unresolvable session ref drops the link and
 * keeps the write (resolveSessionConversation).
 */
export async function createWorkContext(
  ctx: { db: any },
  opts: DataContextOpts & { conversation_id?: string },
) {
  const conversation = opts.conversation_id
    ? await resolveSessionConversation(ctx, opts.userId, opts.conversation_id)
    : null;
  const convTeamId = conversation ? teamVisibleConvTeam(conversation) : undefined;
  const db = await createDataContext(ctx, {
    userId: opts.userId,
    project_path: opts.project_path,
    ...explicitWorkspace(opts, convTeamId ? { workspace: "team" as const, team_id: convTeamId } : {}),
  });
  return { db, conversation };
}

export async function createDataContext(ctx: { db: any }, opts: DataContextOpts) {
  const workspace = await resolveWorkspace(ctx, opts);
  const key = workspaceKey(workspace);
  const projectPath = opts.project_path;

  // Both axes for a row written in this workspace: team_id (routing) and
  // workspace (access). A table outside SCOPED_TABLES that is still
  // workspace-owned (signals) stamps these itself.
  const axes = { team_id: workspace.type === "team" ? workspace.teamId : undefined, workspace: key };

  const self = {
    workspace,
    workspaceKey: key,
    axes,
    userId: opts.userId,
    projectPath,

    // Every scoped insert carries BOTH axes: team_id (routing) and workspace
    // (access). At the data-context boundary they agree, because the context
    // was resolved from one workspace choice; the two only diverge later
    // through conversation-visibility propagation (private work routed to a
    // team). A caller may pass an explicit `workspace` to mint that divergence
    // deliberately.
    async insert(table: string, fields: Record<string, any>) {
      const now = Date.now();
      const doc: Record<string, any> = {
        ...fields,
        user_id: opts.userId,
        created_at: fields.created_at ?? now,
        updated_at: now,
      };
      if (SCOPED_TABLES.has(table)) {
        doc.team_id = axes.team_id;
        doc.workspace = typeof fields.workspace === "string" && fields.workspace ? fields.workspace : axes.workspace;
        if (projectPath && !doc.project_path) {
          doc.project_path = projectPath;
        }
      }
      return ctx.db.insert(table, doc);
    },

    query(table: string) {
      const applyProjectScope = SCOPED_TABLES.has(table) && projectPath && opts.narrowToProject !== false;
      if (!SCOPED_TABLES.has(table)) return ctx.db.query(table);
      // by_workspace is the chokepoint index. Legacy rows (no stored key yet)
      // ride the old routing index for the team space / owner index for the
      // personal space, filtered by their computed key — same answer, one
      // predicate, until the backfill retires the fallback.
      const base = wrapWorkspaceQuery(ctx, table, workspace, key, opts.userId);
      return applyProjectScope ? wrapProjectQuery(base, projectPath) : base;
    },

    async get(id: any) {
      const doc = await ctx.db.get(id);
      if (!doc) return null;
      if (!(await canAccess(ctx, doc, opts.userId, workspace, key))) return null;
      return doc;
    },

    // One row by id, kept only where query(table) would list it: the same
    // workspace key and project narrowing, not get's owner-always rule. A
    // reader that knows its ids (a plan's tasks) reads them without walking
    // the workspace.
    async getScoped(table: string, id: any) {
      if (!SCOPED_TABLES.has(table)) throw new Error(`getScoped reads a workspace-scoped table; ${table} is not one`);
      const docId = ctx.db.normalizeId(table, String(id));
      const doc = docId ? await ctx.db.get(docId) : null;
      if (!doc || !(await inWorkspaceKey(ctx, doc, workspace, key, opts.userId))) return null;
      if (projectPath && opts.narrowToProject !== false && !matchesProjectPath(doc, projectPath)) return null;
      return doc;
    },

    async patch(id: any, fields: Record<string, any>) {
      const doc = await ctx.db.get(id);
      if (!doc || !(await canAccess(ctx, doc, opts.userId, workspace, key))) {
        throw new Error("Not found or no access");
      }
      return ctx.db.patch(id, { ...fields, updated_at: Date.now() });
    },

    async delete(id: any) {
      const doc = await ctx.db.get(id);
      if (!doc || !(await canAccess(ctx, doc, opts.userId, workspace, key))) {
        throw new Error("Not found or no access");
      }
      return ctx.db.delete(id);
    },

  };

  return self;
}

// Deleting a team has no cascade for everything stamped with its id, so a
// team reference must be checked against the row before it is treated as an
// access boundary. Missing team = the reference is debris, not a denial.
async function teamExists(ctx: { db: any }, teamId: Id<"teams">): Promise<boolean> {
  const team = await ctx.db.get(teamId);
  return !!team && !team.deleted_at;
}

async function resolveWorkspace(ctx: { db: any }, opts: DataContextOpts): Promise<Workspace> {
  if (opts.workspace === "personal") {
    return { type: "personal", userId: opts.userId };
  }
  if (opts.workspace === "team" && opts.team_id) {
    // An explicit team that no longer exists is dangling data, not an access
    // question — the same rule as the mapping branch below. Callers derive
    // this team from a conversation's stamp (tasks/plans/docs create), and a
    // row stamped before its team was deleted must fall through to the
    // directory rule, not fail "team membership required" (codecast repo,
    // 2026-08-30: 4347 conversations carried a team deleted in April).
    if (await teamExists(ctx, opts.team_id)) {
      await requireTeamMembership(ctx, opts.userId, opts.team_id);
      return { type: "team", teamId: opts.team_id };
    }
  } else if (opts.workspace === "team") {
    invalidScope("team_id is required for the team workspace");
  }
  if (opts.project_path) {
    // Directory mappings are the whole rule: a mapped path scopes to its team,
    // an unmapped path is "Only Me" and scopes to the personal workspace. No
    // active-team fallback here — that fallback is how work items created from
    // private directories used to leak into the user's team (ct-38419).
    const mappings: DirectoryMapping[] = await ctx.db
      .query("directory_team_mappings")
      .withIndex("by_user_id", (q: any) => q.eq("user_id", opts.userId))
      .collect();
    const result = resolveTeamForPath(mappings, opts.project_path, undefined);
    if (result.teamId) {
      // A mapping whose team row was deleted is dangling data, not an access
      // question: failing closed here bricked every task/plan/doc operation
      // from the mapped directory with no way to self-heal (codecast repo,
      // 2026-08-30 — the team died in April, the mapping survived). A missing
      // team resolves as unmapped; a LIVE team without membership still fails
      // closed exactly as before.
      if (!(await teamExists(ctx, result.teamId))) {
        return { type: "personal", userId: opts.userId };
      }
      if (!(await isTeamMember(ctx, opts.userId, result.teamId))) {
        forbidden("Forbidden: directory mapping points to a team the user cannot access");
      }
      return { type: "team", teamId: result.teamId };
    }
    return { type: "personal", userId: opts.userId };
  }
  return { type: "personal", userId: opts.userId };
}

// Owner always; otherwise the row's ACCESS key must equal the context's key.
// team_id is never consulted here — a team-routed private row (team_id: T,
// workspace: user:<owner>) is invisible to every other member of T.
async function canAccess(
  ctx: { db: any },
  doc: any,
  userId: Id<"users">,
  _workspace: Workspace,
  key: WorkspaceKey,
): Promise<boolean> {
  if (String(doc.user_id) === String(userId)) return true;
  return (await resolveWorkspaceKey(ctx, doc)) === key;
}

// A row is in the workspace when its ACCESS key equals the context's key. A
// stored key decides alone; a row from before the backfill must also be this
// team's (or, personal, this owner's) by routing, then its computed key decides.
async function inWorkspaceKey(ctx: { db: any }, d: any, workspace: Workspace, key: WorkspaceKey, userId: Id<"users">): Promise<boolean> {
  if (typeof d.workspace === "string" && d.workspace) return d.workspace === key;
  const mine = workspace.type === "team" ? String(d.team_id) === String(workspace.teamId) : String(d.user_id) === String(userId);
  return mine && (await resolveWorkspaceKey(ctx, d)) === key;
}

// Chokepoint query for a scoped table: rows whose ACCESS key equals the
// context's key. Reads by_workspace, then unions the legacy rows (no stored key
// yet), filtered by their computed key — so the answer is identical before and
// after the backfill. A caller may narrow the keyed side with another index
// that leads with workspace (`withIndex("by_workspace_status", ...)`); its rows
// are still checked against the key, so the range cannot widen access.
function wrapWorkspaceQuery(
  ctx: { db: any },
  table: string,
  workspace: Workspace,
  key: WorkspaceKey,
  userId: Id<"users">,
): any {
  // The legacy side reads unkeyed rows straight off by_workspace (a missing
  // key and "" are both index values), then keeps this team's or this owner's.
  // Reading them through by_team_id with a filter read every keyed row in the
  // team as well: 22k rows and 48 MB for one `cast task ls` on a large team.
  const mine = (q: any) => workspace.type === "team"
    ? q.eq(q.field("team_id"), workspace.teamId)
    : q.eq(q.field("user_id"), userId);
  const legacyBases = () => [undefined, ""].map((empty) =>
    ctx.db.query(table).withIndex("by_workspace", (q: any) => q.eq("workspace", empty)).filter(mine));

  const build = (mods: Array<(q: any) => any>, index?: [string, any]) => {
    let a = index
      ? ctx.db.query(table).withIndex(index[0], index[1])
      : ctx.db.query(table).withIndex("by_workspace", (q: any) => q.eq("workspace", key));
    let legacy = legacyBases();
    for (const m of mods) { a = m(a); legacy = legacy.map(m); }
    return [a, legacy] as const;
  };
  const merge = async (mods: Array<(q: any) => any>, index?: [string, any]): Promise<any[]> => {
    const [a, legacy] = build(mods, index);
    const out: any[] = [];
    const seen = new Set<string>();
    for (const d of [...await a.collect(), ...(await Promise.all(legacy.map((q: any) => q.collect()))).flat()]) {
      if (seen.has(String(d._id))) continue;
      if (await inWorkspaceKey(ctx, d, workspace, key, userId)) { seen.add(String(d._id)); out.push(d); }
    }
    return out;
  };

  const wrap = (mods: Array<(q: any) => any>, index?: [string, any]): any => ({
    filter: (fn: any) => wrap([...mods, (q) => q.filter(fn)], index),
    order: (dir: any) => wrap([...mods, (q) => q.order(dir)], index),
    // Only a workspace-led index narrows the keyed side; any other is ignored,
    // because the scope index is fixed.
    withIndex: (name: string, fn: any) => wrap(mods, name.startsWith("by_workspace") ? [name, fn] : index),
    async collect() { return merge(mods, index); },
    async first() { return (await merge(mods, index))[0] ?? null; },
    async take(n: number) { return (await merge(mods, index)).slice(0, n); },
    async paginate(opts: any) {
      // Pagination rides the keyed index; legacy rows (no stored key) join
      // only after the backfill. Every page is still filtered by the key so
      // the boundary never depends on the index alone.
      const [a] = build(mods, index);
      const result = await a.paginate(opts);
      const page: any[] = [];
      for (const d of result.page) {
        if (await inWorkspaceKey(ctx, d, workspace, key, userId)) page.push(d);
      }
      return { ...result, page };
    },
  });
  return wrap([]);
}

function matchesProjectPath(d: any, projectPath: string): boolean {
  return !d.project_path || pathIsWithin(d.project_path, projectPath) || !!(d.git_root && pathIsWithin(d.git_root, projectPath));
}

function wrapProjectQuery(inner: any, projectPath: string): any {
  const matchesProject = (d: any) => matchesProjectPath(d, projectPath);
  const wrap = (q: any) => ({
    filter: (fn: any) => wrap(q.filter(fn)),
    order: (dir: any) => wrap(q.order(dir)),
    async collect() {
      const results = await q.collect();
      return results.filter(matchesProject);
    },
    async first() {
      const results = await q.collect();
      return results.find(matchesProject) ?? null;
    },
    async take(n: number) {
      const results = await q.collect();
      return results.filter(matchesProject).slice(0, n);
    },
    withIndex: (name: string, fn: any) => wrap(q.withIndex(name, fn)),
    async paginate(opts: any) {
      const result = await q.paginate(opts);
      return { ...result, page: result.page.filter(matchesProject) };
    },
  });
  return wrap(inner);
}
