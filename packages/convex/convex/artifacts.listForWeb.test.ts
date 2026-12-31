// listForWeb stamps every page with its workspace and lets a teammate's page
// through only when that workspace is a team the two share. Runs the handler
// against a tiny fake db (same shape as calls.test.ts).
import { describe, expect, test } from "bun:test";
import { GALLERY_LIMIT, listForWeb } from "./artifacts";
import { run as mcpRun } from "./mcpTools";
import { restampPagesLinkedTo, stampPageWorkspace } from "./lib/pageWorkspace";

// `reads` counts every get and every document an index query returns (at least
// one per query): stricter than Convex's 4,096 cap on index ranges, and it
// bounds the documents a query scans as well.
function fakeCtx(viewer: string, rows: Record<string, any[]>, reads = { n: 0 }) {
  const byId = new Map<string, any>();
  for (const table of Object.values(rows)) for (const r of table) byId.set(r._id, r);
  // One map per table and set of fields, built on first use, as an index is: a scan of the table per query took
  // seconds on the big team's 200,000 comments. A patch may move a row between keys, so it drops the maps.
  const indexes = new Map<string, Map<string, any[]>>();
  const lookup = (table: string, eqs: Array<[string, any]>): any[] => {
    const name = JSON.stringify([table, ...eqs.map(([f]) => f)]);
    let index = indexes.get(name);
    if (!index) {
      index = new Map();
      for (const r of rows[table] ?? []) {
        const key = JSON.stringify(eqs.map(([f]) => String(r[f])));
        const at = index.get(key);
        if (at) at.push(r);
        else index.set(key, [r]);
      }
      indexes.set(name, index);
    }
    return [...(index.get(JSON.stringify(eqs.map(([, v]) => String(v)))) ?? [])];
  };
  const result = (hit: any[]) => ({
    collect: async () => ((reads.n += Math.max(1, hit.length)), hit),
    first: async () => (reads.n++, hit[0] ?? null),
    take: async (n: number) => ((reads.n += Math.max(1, Math.min(n, hit.length))), hit.slice(0, n)),
    [Symbol.asyncIterator]: async function* () {
      reads.n++;
      for (const r of hit) {
        reads.n++;
        yield r;
      }
    },
  });
  return {
    auth: { getUserIdentity: async () => ({ subject: `${viewer}|sess`, tokenIdentifier: "x" }) },
    db: {
      query: (table: string) => ({
        withIndex: (_i: string, builder: any) => {
          const eqs: Array<[string, any]> = [];
          builder({ eq(f: string, v: any) { eqs.push([f, v]); return this; } });
          const hit = lookup(table, eqs);
          return {
            ...result(hit),
            order: (dir: "asc" | "desc") =>
              result([...hit].sort((a, b) => (dir === "desc" ? b.updated_at - a.updated_at : a.updated_at - b.updated_at))),
          };
        },
      }),
      get: async (id: string) => (reads.n++, byId.get(id) ?? null),
      normalizeId: (_t: string, id: string) => id,
      patch: async (id: string, fields: Record<string, any>) => { Object.assign(byId.get(id), fields); indexes.clear(); },
    },
  } as any;
}

const page = (id: string, user_id: string, extra: Record<string, any> = {}) => ({
  _id: id, slug: id, user_id, title: id, storage_id: "s", size: 1, version: 1,
  created_at: 1, updated_at: 1, ...extra,
});

describe("listForWeb workspace scoping", () => {
  test("stamps each page's workspace and keeps teammates' pages to shared teams", async () => {
    const ctx = fakeCtx("u1", {
      users: [{ _id: "u1", name: "Me" }, { _id: "u2", name: "Mate" }],
      team_memberships: [
        { _id: "m1", user_id: "u1", team_id: "t1" },
        { _id: "m2", user_id: "u2", team_id: "t1", visibility: "full" },
        { _id: "m3", user_id: "u2", team_id: "t2", visibility: "full" },
      ],
      conversations: [
        { _id: "c1", team_id: "t1" },
        { _id: "c2", team_id: "t2" },
        { _id: "c3", team_id: "t1", is_private: true },
      ],
      tasks: [{ _id: "k1", user_id: "u2", workspace: "team:t1" }],
      artifacts: [
        page("mine-team", "u1", { session_conversation_id: "c1" }),
        page("mine-solo", "u1"),
        page("mate-shared", "u2", { session_conversation_id: "c1" }),
        page("mate-task", "u2", { session_conversation_id: "c2", task_id: "k1" }),
        page("mate-other-team", "u2", { session_conversation_id: "c2" }),
        page("mate-private", "u2", { session_conversation_id: "c3" }),
        page("mate-solo", "u2"),
      ],
    });
    const handler = (listForWeb as any)._handler ?? (listForWeb as any).handler;
    const { artifacts } = await handler(ctx, {});
    const got = Object.fromEntries(artifacts.map((a: any) => [a.slug, [a.workspace, a.author_id, a.mine]]));
    expect(got).toEqual({
      "mine-team": ["team:t1", "u1", true],
      "mine-solo": ["user:u1", "u1", true],
      "mate-shared": ["team:t1", "u2", false],
      "mate-task": ["team:t1", "u2", false],
    });
  });
});

describe("listForWeb read budget", () => {
  test("an account with thousands of pages stays under Convex's read cap and gets its newest pages", async () => {
    const pages: any[] = [];
    const tasks: any[] = [];
    for (const owner of ["u1", "u2", "u3"]) {
      for (let i = 0; i < 2000; i++) {
        const task_id = `${owner}-k${i}`;
        tasks.push({ _id: task_id, user_id: owner, workspace: "team:t1" });
        pages.push(page(`${owner}-p${i}`, owner, { task_id, updated_at: i * 3 + (owner === "u2" ? 1 : 0) }));
      }
    }
    const reads = { n: 0 };
    const ctx = fakeCtx("u1", {
      users: [{ _id: "u1" }, { _id: "u2" }, { _id: "u3" }],
      team_memberships: [
        { _id: "m1", user_id: "u1", team_id: "t1" },
        { _id: "m2", user_id: "u2", team_id: "t1", visibility: "full" },
        { _id: "m3", user_id: "u3", team_id: "t1", visibility: "full" },
      ],
      tasks,
      artifacts: pages,
    }, reads);
    const handler = (listForWeb as any)._handler ?? (listForWeb as any).handler;
    const { artifacts } = await handler(ctx, {});
    expect(reads.n).toBeLessThan(4096);
    expect(artifacts).toHaveLength(GALLERY_LIMIT);
    expect(artifacts[0].slug).toBe("u2-p1999");
    const times = artifacts.map((a: any) => a.updated_at);
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });
});

// ct-88526: prod still hit the cap (eg-2812) after the per-owner scan cap,
// because the scan grows with team size: every teammate adds up to
// GALLERY_SCAN_PER_OWNER pages, each costing a workspace read, hidden ones too.
// Pages carry their stored workspace (stamped at publish), so the gallery
// reads teammates' pages by key and never reads the hidden ones.
const run = async (ctx: any) => ((listForWeb as any)._handler ?? (listForWeb as any).handler)(ctx, {});

function bigTeam(opts: { members?: number; pagesEach?: number; hiddenEach?: number; stamped?: boolean } = {}) {
  const members = Array.from({ length: opts.members ?? 20 }, (_, i) => `u${i + 1}`);
  const pages: any[] = [];
  const conversations: any[] = [];
  const comments: any[] = [];
  const add = (owner: string, i: number, team: string) => {
    const conv = `${owner}-${team}-c${i}`;
    conversations.push({ _id: conv, team_id: team });
    const id = `${owner}-${team}-p${i}`;
    pages.push(page(id, owner, { session_conversation_id: conv, workspace: opts.stamped === false ? undefined : `team:${team}`, updated_at: i * members.length + members.indexOf(owner) }));
    for (let c = 0; c < 5; c++) comments.push({ _id: `${id}-m${c}`, artifact_id: id, status: c ? "resolved" : "open" });
  };
  for (const owner of members) {
    for (let i = 0; i < (opts.pagesEach ?? 300); i++) add(owner, i, "t1");
    // The viewer is not in t2: these are teammates' pages the viewer cannot see.
    if (owner !== "u1") for (let i = 0; i < (opts.hiddenEach ?? 300); i++) add(owner, i, "t2");
  }
  return {
    users: members.map((_id) => ({ _id })),
    team_memberships: [
      ...members.map((u, i) => ({ _id: `m${i}`, user_id: u, team_id: "t1", visibility: "full" })),
      ...members.slice(1).map((u, i) => ({ _id: `n${i}`, user_id: u, team_id: "t2", visibility: "full" })),
    ],
    conversations,
    artifact_comments: comments,
    artifacts: pages,
  };
}

describe("listForWeb read budget on a big team", () => {
  test("a 20-member team with hundreds of pages each, half hidden, stays under the cap", async () => {
    const reads = { n: 0 };
    const { artifacts } = await run(fakeCtx("u1", bigTeam(), reads));
    expect(reads.n).toBeLessThan(4096);
    expect(artifacts).toHaveLength(GALLERY_LIMIT);
    expect(artifacts.every((a: any) => a.workspace === "team:t1" || a.mine)).toBe(true);
    expect(artifacts.filter((a: any) => !a.mine).length).toBeGreaterThan(0);
    expect(artifacts.find((a: any) => !a.mine)?.comments_open).toBe(1);
  });

  test("the task's fixture: 10 members, 200 visible and 300 hidden pages each", async () => {
    const reads = { n: 0 };
    const { artifacts } = await run(fakeCtx("u1", bigTeam({ members: 10, pagesEach: 200, hiddenEach: 300 }), reads));
    expect(reads.n).toBeLessThan(4096);
    expect(artifacts).toHaveLength(GALLERY_LIMIT);
    expect(artifacts.every((a: any) => a.workspace === "team:t1" || a.mine)).toBe(true);
  });

  test("before the backfill, unstamped pages list the same way and stay under the cap", async () => {
    const reads = { n: 0 };
    const stamped = await run(fakeCtx("u1", bigTeam({ members: 10 })));
    const { artifacts } = await run(fakeCtx("u1", bigTeam({ members: 10, stamped: false }), reads));
    expect(reads.n).toBeLessThan(4096);
    expect(artifacts.map((a: any) => a.slug)).toEqual(stamped.artifacts.map((a: any) => a.slug));
  });

  test("teammates' hidden pages cost no reads", async () => {
    const none = { n: 0 };
    const many = { n: 0 };
    const a = await run(fakeCtx("u1", bigTeam({ hiddenEach: 0 }), none));
    const b = await run(fakeCtx("u1", bigTeam({ hiddenEach: 2000 }), many));
    expect(many.n).toBe(none.n);
    expect(b.artifacts.map((x: any) => x.slug).filter((s: string) => !s.startsWith("u1-"))).toEqual(
      a.artifacts.map((x: any) => x.slug).filter((s: string) => !s.startsWith("u1-")),
    );
  });

  // Review probe (jx7dadk): teammates whose newest pages are in a team the
  // viewer is not in still show their pages in the team they share.
  test("teammates' shared pages are not crowded out by their newer pages elsewhere", async () => {
    const fx = bigTeam({ members: 6, pagesEach: 50, hiddenEach: 0 });
    for (const owner of ["u2", "u3", "u4", "u5", "u6"]) {
      for (let i = 0; i < 250; i++) {
        fx.conversations.push({ _id: `${owner}-x${i}`, team_id: "t2" });
        fx.artifacts.push(page(`${owner}-x${i}`, owner, { session_conversation_id: `${owner}-x${i}`, workspace: "team:t2", updated_at: 10_000 + i }));
      }
    }
    fx.team_memberships = fx.team_memberships.filter((m: any) => !(m.user_id === "u1" && m.team_id === "t2"));
    const { artifacts } = await run(fakeCtx("u1", fx));
    expect(artifacts.filter((a: any) => !a.mine)).toHaveLength(250);
    expect(artifacts.every((a: any) => a.workspace === "team:t1")).toBe(true);
  });

  test("a stale stored key never leaks a page the live rule hides", async () => {
    const { artifacts } = await run(fakeCtx("u1", {
      users: [{ _id: "u1" }, { _id: "u2" }],
      team_memberships: [
        { _id: "m1", user_id: "u1", team_id: "t1" },
        { _id: "m2", user_id: "u2", team_id: "t1", visibility: "full" },
      ],
      conversations: [{ _id: "c1", team_id: "t1", is_private: true }, { _id: "c2", team_id: "t1" }],
      artifacts: [
        page("went-private", "u2", { session_conversation_id: "c1", workspace: "team:t1" }),
        page("shared", "u2", { session_conversation_id: "c2", workspace: "team:t1" }),
      ],
    }));
    expect(artifacts.map((a: any) => a.slug)).toEqual(["shared"]);
  });

  test("MCP list_pages stays under the cap on the big team", async () => {
    const reads = { n: 0 };
    const out = await (mcpRun as any)._handler(fakeCtx("u1", bigTeam(), reads), { user_id: "u1", tool: "list_pages", args: { limit: 100 }, auth: "grant" });
    expect(out.ok).toBe(true);
    expect(out.result.pages).toHaveLength(100);
    expect(reads.n).toBeLessThan(4096);
  });
});

describe("page workspace stamp", () => {
  test("restamping follows a session that leaves the team", async () => {
    const rows = {
      conversations: [{ _id: "c1", team_id: "t1" }],
      artifacts: [page("p1", "u2", { session_conversation_id: "c1" })],
    };
    const ctx = fakeCtx("u2", rows);
    expect(await stampPageWorkspace(ctx, "p1" as any)).toBe(true);
    expect(rows.artifacts[0].workspace).toBe("team:t1");
    expect(await stampPageWorkspace(ctx, "p1" as any)).toBe(false);
    rows.conversations[0].is_private = true as any;
    expect(await restampPagesLinkedTo(ctx, { conversation: "c1" as any })).toBe(1);
    expect(rows.artifacts[0].workspace).toBe("user:u2");
  });
});

// F48: team editing reaches exactly the pages listForWeb shows a teammate:
// members of the page's own team, never of every team the owner is in.
import { teamEditAuth } from "./artifacts";

describe("teamEditAuth scope", () => {
  const rows = () => ({
    users: [{ _id: "u1", name: "Owner" }, { _id: "u2", name: "Mate" }, { _id: "u3", name: "Other" }],
    team_memberships: [
      { _id: "m1", user_id: "u1", team_id: "t1", visibility: "full" },
      { _id: "m2", user_id: "u2", team_id: "t1" },
      { _id: "m3", user_id: "u1", team_id: "t2", visibility: "full" },
      { _id: "m4", user_id: "u3", team_id: "t2" },
    ],
    conversations: [{ _id: "c1", team_id: "t1" }],
    artifacts: [
      page("team-page", "u1", { session_conversation_id: "c1", edit_mode: "team" }),
      page("solo-page", "u1", { edit_mode: "team" }),
    ],
  });
  const run = (slug: string, editor: string) =>
    ((teamEditAuth as any)._handler)(fakeCtx(editor, rows()), { slug, editor_user_id: editor });

  test("a member of the page's team may edit; a member of the owner's other team may not", async () => {
    expect((await run("team-page", "u2"))?.is_owner).toBe(false);
    expect(await run("team-page", "u3")).toBeNull();
  });

  test("a page in the owner's personal space has no team editors", async () => {
    expect(await run("solo-page", "u2")).toBeNull();
    expect((await run("solo-page", "u1"))?.is_owner).toBe(true);
  });
});
