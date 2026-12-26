import { describe, expect, test } from "bun:test";
import { applyEditVersion, cachePolicy, REVOCATION_BOUND_MS } from "./artifactsHttp";
import { MAX_DOCUMENT_BYTES } from "./artifacts";

async function sha256Hex(s: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

type AssetSeed = { path: string; storage_id: string; content_type: string; size: number; body: string };

// Hand-rolled action ctx in the style of artifacts.test.ts: just enough
// storage + runQuery/runMutation surface for applyEditVersion, recording
// every blob store/delete so assertions can inspect ordering.
function makeEditCtx(opts: { assets?: AssetSeed[] } = {}) {
  let n = 0;
  const stored: Array<{ id: string; type: string; blob: Blob }> = [];
  const storageDeletes: string[] = [];
  const queries: Array<Record<string, any>> = [];
  const mutations: Array<Record<string, any>> = [];
  const blobsById = new Map<string, Blob>();
  for (const a of opts.assets ?? []) blobsById.set(a.storage_id, new Blob([a.body], { type: a.content_type }));
  const ctx = {
    storage: {
      store: async (blob: Blob) => {
        const id = `st_${n++}`;
        stored.push({ id, type: blob.type, blob });
        blobsById.set(id, blob);
        return id;
      },
      get: async (id: string) => blobsById.get(id) ?? null,
      delete: async (id: string) => {
        storageDeletes.push(id);
      },
    },
    runQuery: async (_fn: unknown, args: Record<string, any>) => {
      queries.push(args);
      return (opts.assets ?? []).map(({ body: _body, ...row }) => row);
    },
    runMutation: async (_fn: unknown, args: Record<string, any>) => {
      mutations.push(args);
      return { version: 8 };
    },
  };
  return { ctx: ctx as never as Parameters<typeof applyEditVersion>[0], stored, storageDeletes, queries, mutations };
}

const baseArtifact = { _id: "a1" as never, version: 3, title: "T", content_hash: "old" };

describe("applyEditVersion", () => {
  test("html edit stores one doc blob and appends a version", async () => {
    const { ctx, stored, storageDeletes, mutations } = makeEditCtx();
    const out = await applyEditVersion(ctx, { ...baseArtifact }, "<h1>hi</h1>", "link editor");
    expect(out).toEqual({ version: 8 });
    expect(stored).toHaveLength(1);
    expect(stored[0].type).toBe("text/html; charset=utf-8");
    expect(storageDeletes).toEqual([]);
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toMatchObject({
      artifact_id: "a1",
      storage_id: "st_0",
      size: new TextEncoder().encode("<h1>hi</h1>").byteLength,
      kind: "html",
      content_hash: await sha256Hex("<h1>hi</h1>"),
      edited_by: "link editor",
      assets: [],
    });
    expect(mutations[0].source_storage_id).toBeUndefined();
  });

  test("markdown edit stores the raw source blob and the rendered doc", async () => {
    const { ctx, stored, mutations } = makeEditCtx();
    const out = await applyEditVersion(ctx, { ...baseArtifact, kind: "markdown" }, "# Title", undefined);
    expect(out).toEqual({ version: 8 });
    expect(stored.map((s) => s.type)).toEqual(["text/markdown; charset=utf-8", "text/html; charset=utf-8"]);
    expect(await stored[0].blob.text()).toBe("# Title");
    expect(await stored[1].blob.text()).toContain("<h1");
    // The hash is over the SOURCE, so a rendering tweak never bumps versions.
    expect(mutations[0]).toMatchObject({
      kind: "markdown",
      source_storage_id: "st_0",
      storage_id: "st_1",
      content_hash: await sha256Hex("# Title"),
      edited_by: undefined,
    });
  });

  test("unchanged markdown short-circuits AFTER storing the source blob, then deletes it", async () => {
    const content = "# Same";
    const { ctx, stored, storageDeletes, mutations } = makeEditCtx();
    const out = await applyEditVersion(
      ctx,
      { ...baseArtifact, kind: "markdown", content_hash: await sha256Hex(content) },
      content,
      "link editor",
    );
    expect(out).toEqual({ version: 3, unchanged: true });
    // The source blob is stored before the hash comparison and cleaned up on
    // the short-circuit; the doc blob is never stored.
    expect(stored).toHaveLength(1);
    expect(stored[0].type).toBe("text/markdown; charset=utf-8");
    expect(storageDeletes).toEqual(["st_0"]);
    expect(mutations).toHaveLength(0);
  });

  test("unchanged html short-circuits with nothing stored or deleted", async () => {
    const { ctx, stored, storageDeletes, mutations } = makeEditCtx();
    const out = await applyEditVersion(ctx, { ...baseArtifact, content_hash: await sha256Hex("<p>x</p>") }, "<p>x</p>", undefined);
    expect(out).toEqual({ version: 3, unchanged: true });
    expect(stored).toHaveLength(0);
    expect(storageDeletes).toEqual([]);
    expect(mutations).toHaveLength(0);
  });

  test("bundle edit carries assets forward as blob COPIES with distinct storage ids", async () => {
    const assets: AssetSeed[] = [
      { path: "a.css", storage_id: "asset_a", content_type: "text/css", size: 6, body: "body{}" },
      { path: "b.js", storage_id: "asset_b", content_type: "text/javascript", size: 3, body: "x=1" },
    ];
    const { ctx, queries, mutations } = makeEditCtx({ assets });
    const out = await applyEditVersion(ctx, { ...baseArtifact, kind: "bundle" }, "<html>new</html>", undefined);
    expect(out).toEqual({ version: 8 });
    expect(queries).toEqual([{ artifact_id: "a1", version: 3 }]);
    const copied = mutations[0].assets as Array<{ path: string; storage_id: string; content_type: string; size: number }>;
    expect(copied).toEqual([
      { path: "a.css", storage_id: "st_1", content_type: "text/css", size: 6 },
      { path: "b.js", storage_id: "st_2", content_type: "text/javascript", size: 3 },
    ]);
    const ids = copied.map((a) => a.storage_id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain("asset_a");
    expect(ids).not.toContain("asset_b");
  });

  test("a bundle never takes the unchanged short-circuit", async () => {
    const content = "<html>same</html>";
    const { ctx, mutations } = makeEditCtx();
    const out = await applyEditVersion(
      ctx,
      { ...baseArtifact, kind: "bundle", content_hash: await sha256Hex(content) },
      content,
      undefined,
    );
    expect(out).toEqual({ version: 8 });
    expect(mutations).toHaveLength(1);
  });

  test("oversized content errors before any doc blob is stored", async () => {
    const { ctx, stored, mutations } = makeEditCtx();
    const out = await applyEditVersion(ctx, { ...baseArtifact }, "a".repeat(MAX_DOCUMENT_BYTES + 1), undefined);
    expect(out).toEqual({ error: "Content exceeds the 8MB limit" });
    expect(stored).toHaveLength(0);
    expect(mutations).toHaveLength(0);
  });
});

// Evidence at publish (docs/architecture/the-line.md L6): the route resolves
// the task or plan BEFORE any blob is stored, passes the binding into
// upsertFromPublish, and reports it in the response. The binding itself is
// tested in taskEvidence.test.ts; this pins the route's contract around it.
import { getFunctionName } from "convex/server";
import { publish } from "./artifactsHttp";

function makePublishCtx(resolveEvidence: (args: Record<string, any>) => Record<string, any>, policyRefusal: string | null = null) {
  const stored: Blob[] = [];
  const queries: Array<{ name: string; args: Record<string, any> }> = [];
  const mutations: Array<{ name: string; args: Record<string, any> }> = [];
  const ctx = {
    storage: {
      store: async (blob: Blob) => { stored.push(blob); return `st_${stored.length}`; },
      delete: async () => {},
    },
    runQuery: async (fn: unknown, args: Record<string, any>) => {
      const name = getFunctionName(fn as never);
      queries.push({ name, args });
      if (name === "artifacts:verify") return { user_id: "users_owner" };
      if (name === "managedDevices:publishRefusal") return policyRefusal;
      if (name === "artifacts:byUserPath") return null;
      if (name === "artifacts:slugTaken") return false;
      if (name === "artifacts:resolveSessionRef") return { short_id: "jx1", conversation_id: "conversations_s1" };
      if (name === "artifacts:resolveEvidence") return resolveEvidence(args);
      if (name === "artifacts:publishGate") return null;
      throw new Error(`unexpected query ${name}`);
    },
    runMutation: async (fn: unknown, args: Record<string, any>) => {
      const name = getFunctionName(fn as never);
      mutations.push({ name, args });
      return { url: "https://codecast.sh/a/fresh", version: 1, updated: false, owner_key: "ok" };
    },
  };
  return { ctx: ctx as never, stored, queries, mutations };
}

const publishRequest = (body: Record<string, unknown>) =>
  new Request("https://x/cli/artifacts/publish", { method: "POST", body: JSON.stringify({ api_token: "t", title: "Report", content: "<h1>hi</h1>", session_ref: "jx1", ...body }) });

describe("publish route evidence binding", () => {
  test("--task rides into resolveEvidence with the session, lands on upsertFromPublish, and comes back in the response", async () => {
    const { ctx, stored, queries, mutations } = makePublishCtx(() => ({
      binding: { task_id: "tasks_t1", plan_id: "plans_p1", station: "in_progress", task_short_id: "ct-1" },
      error: null,
    }));
    const res = await (publish as any)._handler(ctx, publishRequest({ task: "ct-1" }));
    expect(res.status).toBe(200);
    const ev = queries.find((q) => q.name === "artifacts:resolveEvidence")!;
    expect(ev.args).toEqual({ user_id: "users_owner", task: "ct-1", plan: undefined, session_conversation_id: "conversations_s1" });
    // The upsert, then the page's live query set (none declared: an empty set clears any old one).
    expect(mutations.map((m) => m.name)).toEqual(["artifacts:upsertFromPublish", "pageData:replaceQueries"]);
    expect(mutations[1].args).toMatchObject({ set_json: "" });
    expect(mutations[0].args).toMatchObject({ task_id: "tasks_t1", plan_id: "plans_p1", station: "in_progress", session_conversation_id: "conversations_s1" });
    expect(stored).toHaveLength(1);
    expect(await res.json()).toMatchObject({ url: "https://codecast.sh/a/fresh", evidence: { task: "ct-1", plan: null, station: "in_progress" } });
  });

  test("a device enrolled in a team that turned public sharing off is a 403 before any blob is stored", async () => {
    const { ctx, stored, mutations } = makePublishCtx(() => ({ binding: {}, error: null }), "Public sharing is turned off by Acme's admins.");
    const res = await (publish as any)._handler(ctx, publishRequest({}));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain("Acme's admins");
    expect(stored).toHaveLength(0);
    expect(mutations).toHaveLength(0);
  });

  test("a task the publisher cannot read is a 404 before any blob is stored", async () => {
    const { ctx, stored, mutations } = makePublishCtx(() => ({ binding: null, error: "Task not found: ct-9" }));
    const res = await (publish as any)._handler(ctx, publishRequest({ task: "ct-9" }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Task not found: ct-9" });
    expect(stored).toHaveLength(0);
    expect(mutations).toHaveLength(0);
  });

  test("no flag: the session still reaches resolveEvidence (a bound session attaches), and an empty binding adds nothing", async () => {
    const { ctx, queries, mutations } = makePublishCtx(() => ({ binding: {}, error: null }));
    const res = await (publish as any)._handler(ctx, publishRequest({ plan: "" }));
    expect(res.status).toBe(200);
    expect(queries.find((q) => q.name === "artifacts:resolveEvidence")!.args).toMatchObject({ task: undefined, plan: undefined, session_conversation_id: "conversations_s1" });
    expect(mutations[0].args.task_id).toBeUndefined();
    expect(mutations[0].args.station).toBeUndefined();
    expect(await res.json()).not.toHaveProperty("evidence");
  });
});

// PARENT-05: a cached body outlives the gate change that was meant to revoke
// it. These pin the promise the origin makes about its NEXT response — bytes
// a viewer already downloaded are nobody's to recall.
describe("cachePolicy", () => {
  const now = 1_700_000_000_000;

  test("public content is cacheable, bounded by the revocation window", () => {
    const policy = cachePolicy({}, now);
    expect(policy).toBe("public, max-age=60, stale-while-revalidate=300");
    const maxAge = Number(policy.match(/max-age=(\d+)/)![1]);
    const stale = Number(policy.match(/stale-while-revalidate=(\d+)/)![1]);
    expect((maxAge + stale) * 1000).toBeLessThanOrEqual(REVOCATION_BOUND_MS);
  });

  test("a password wall makes every representation private and unstored", () => {
    expect(cachePolicy({ password_hash: "ph" }, now)).toBe("private, no-store");
  });

  test("an email wall does too", () => {
    expect(cachePolicy({ email_gate: true }, now)).toBe("private, no-store");
  });

  test("a far expiry does not shorten the window", () => {
    expect(cachePolicy({ expires_at: now + 7 * 24 * 3600_000 }, now)).toBe(
      "public, max-age=60, stale-while-revalidate=300",
    );
  });

  test("a near expiry caps the window at the moment the page stops existing", () => {
    expect(cachePolicy({ expires_at: now + 90_000 }, now)).toBe("public, max-age=90");
    expect(cachePolicy({ expires_at: now + 5_000 }, now)).toBe("public, max-age=5");
  });

  test("an already-expired page is never cached", () => {
    expect(cachePolicy({ expires_at: now - 1 }, now)).toBe("private, no-store");
  });

  // Historical versions and versioned assets used to carry max-age=3600 with a
  // day of stale-while-revalidate. A numbered version's content is immutable;
  // its availability after a delete is not.
  test("no representation may outlive the revocation bound", () => {
    for (const a of [{}, { expires_at: now + 10 * 3600_000 }]) {
      const policy = cachePolicy(a, now);
      const total = [...policy.matchAll(/=(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
      expect(total * 1000).toBeLessThanOrEqual(REVOCATION_BOUND_MS);
    }
  });
});

// Living pages: the bar reads the publishing session's state from ?meta=1,
// and the comment route carries each comment's "Send to agent" choice to the
// mutation, which alone decides whether it is honored.
import { comment as commentRoute, serve } from "./artifactsHttp";

describe("living pages over HTTP", () => {
  const artifact = {
    _id: "a1", slug: "s1", title: "T", version: 4, updated_at: 100, kind: "html", views: 2,
    comment_count: 1, open_comments: [{ id: "c1", text: "x", delivered: true, delivered_at: 150, role: "owner" }],
    session_short_id: "jx1", session_title: "Session", owner_key: "ok",
  };
  const agent = { state: "working", since: 140, awaiting_since: 150 };

  test("?meta=1 carries the session's agent state next to the comments, in two reads", async () => {
    const seen: Array<[string, unknown]> = [];
    const versions = [{ version: 4, title: "T", size: 1, published_at: 100, edited_by: null }];
    const ctx = {
      runQuery: async (fn: unknown, args: unknown) => {
        const name = getFunctionName(fn as never);
        seen.push([name, args]);
        if (name === "artifacts:bySlug") return artifact;
        if (name === "artifacts:metaExtras") return { versions, agent };
        throw new Error(`unexpected query ${name}`);
      },
    };
    const res = await (serve as any)._handler(ctx, new Request("https://x/cli/a/s1?meta=1"));
    const body = await res.json();
    expect(body.agent).toEqual(agent);
    expect(body.versions).toEqual(versions);
    expect(body).toMatchObject({ version: 4, updated_at: 100, views: 2, comment_count: 1 });
    expect(body.comments[0]).toMatchObject({ delivered: true, role: "owner" });
    // The gates' row is reused: the page is looked up by slug once, then by id.
    expect(seen).toEqual([["artifacts:bySlug", { slug: "s1" }], ["artifacts:metaExtras", { artifact_id: "a1" }]]);
  });

  test("the comment route passes the batch and per-comment deliver flags through", async () => {
    const calls: Array<Record<string, any>> = [];
    const ctx = { runMutation: async (_fn: unknown, args: Record<string, any>) => { calls.push(args); return { delivered: true, count: 2 }; } };
    await (commentRoute as any)._handler(ctx, new Request("https://x/cli/artifacts/comment", {
      method: "POST",
      body: JSON.stringify({ slug: "s1", author_name: "A", deliver: false, identity_token: "tok", comments: [
        { text: "one", deliver: true }, { text: "two", deliver: "yes" }, { text: "three" },
      ] }),
    }));
    expect(calls[0].deliver).toBe(false);
    expect(calls[0].comments.map((c: any) => c.deliver)).toEqual([true, undefined, undefined]);
  });
});

// F43: the email wall's ?meta=1 exception is for the page's own meta JSON.
// It must not open the live data route or assets behind the wall.
describe("email wall and ?meta=1", () => {
  const artifact = {
    _id: "a1", slug: "s1", title: "T", version: 1, updated_at: 100, kind: "html", views: 0,
    comment_count: 0, open_comments: [], owner_key: "ok", email_gate: true,
  };
  const ctxFor = (seen: string[]) => ({
    runQuery: async (fn: unknown) => {
      const name = getFunctionName(fn as never);
      seen.push(name);
      if (name === "artifacts:bySlug") return artifact;
      if (name === "artifacts:metaExtras") return { versions: [], agent: null };
      throw new Error(`unexpected query ${name}`);
    },
  });

  test("_data?meta=1 without the e token stays behind the wall", async () => {
    const seen: string[] = [];
    const res = await (serve as any)._handler(ctxFor(seen), new Request("https://x/cli/a/s1/_data?meta=1"));
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(seen).toEqual(["artifacts:bySlug"]);
  });

  test("the page's own ?meta=1 stays open", async () => {
    const res = await (serve as any)._handler(ctxFor([]), new Request("https://x/cli/a/s1?meta=1"));
    expect(res.status).toBe(200);
    expect((await res.json()).gated.email).toBe(true);
  });
});

// The editor document holds the owner/edit key in its fragment, so its
// markdown preview must never turn an editor's source into a script link.
import { editorPage } from "./artifactEditorPage";

describe("editor markdown preview links", () => {
  const html = editorPage({ slug: "s", title: "t", kind: "markdown", source: "x", version: 1, apiBase: "https://a", shareUrl: "https://s" } as any);
  const src = html.match(/var mdr=function\(src\)\{[\s\S]*?\n  \};/)![0];
  const mdr = new Function(`${src}; return mdr;`)() as (s: string) => string;

  test("script and data schemes render as text", () => {
    for (const s of ["[a](javascript:alert(1))", "[a](java\tscript:x)", "[a](JaVaScRiPt:x)", "[a](data:text/html,x)"]) {
      expect(mdr(s)).not.toContain("<a ");
    }
  });

  test("web, mail and relative links still link", () => {
    expect(mdr("[a](https://x.com)")).toContain('<a href="https://x.com">');
    expect(mdr("[a](/rel)")).toContain('<a href="/rel">');
    expect(mdr("[a](mailto:a@b.c)")).toContain('href="mailto:a@b.c"');
  });
});
