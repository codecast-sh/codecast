import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { upsertWorkflowFor } from "./workflows";

// workflows.repository: which repository a library flow's runs start in. A save names it, and a one-time stamp names it
// for flows saved before saves did.
const graph = (hash: string) => ({ name: "onefix", slug: "onefix", source: `digraph onefix { a [id="${hash}"] }`, nodes: [], edges: [], origin: { device_id: "d", root: "/srv/line-flows", file: "onefix.cast", files: [], graph_hash: hash, nodes: [] } });

async function world() {
  const t = convexTest(schema, allModules);
  const user = await t.run((ctx: any) => ctx.db.insert("users", { name: "Ana" }));
  const save = (hash: string, over: Record<string, any> = {}) => t.run((ctx: any) => upsertWorkflowFor(ctx, user as any, { ...graph(hash), save: true, ...over })) as Promise<any>;
  const row = (id: any): Promise<any> => t.run((ctx: any) => ctx.db.get(id));
  return { t, save, row };
}

describe("a library flow's repository", () => {
  test("a save names it without the remote's credentials, and a save that names none leaves it", async () => {
    const { save, row } = await world();
    const { id } = await save("h1", { library: "switch", repository: `https://x-access-token:${"gho_" + "secret"}@github.com/Acme/Product.git` });
    expect((await row(id)).repository).toBe("github.com/acme/product");
    await save("h2");
    await save("h3", { repository: "/srv/deploy/repo" });
    expect(await row(id)).toMatchObject({ repository: "github.com/acme/product", origin: { graph_hash: "h3" } });
  });

  test("a flow outside the library names none, and a run's own push never moves a library flow's", async () => {
    const { save, row } = await world();
    const { id } = await save("h1", { save: undefined, repository: "git@github.com:Acme/Tool.git" });
    expect((await row(id)).repository).toBeUndefined();
    await save("h2", { library: "switch", repository: "git@github.com:Acme/Product.git" });
    await save("h3", { save: undefined, repository: "git@github.com:Acme/Tool.git" });
    expect((await row(id)).repository).toBe("github.com/acme/product");
  });

  test("a flow shared by every repository is tied to none by a save, and saying so later clears what one named", async () => {
    const { t, save, row } = await world();
    const from = { library: "switch", repository: "git@github.com:Acme/Tool.git" };
    // The library's Change, a team's variant of it, a segment that works on a branch, and a flow that says so outright.
    const shared = { review: `digraph review { graph [kind="segment", takes="task,branch"] }`, change: `digraph change { graph [kind="line", takes="branch"] }`, "tool-change": `digraph v { graph [extends="change"] }`, tidy: `digraph tidy { graph [kind="line", takes="task", repository="any"] }` };
    for (const [slug, source] of Object.entries(shared)) expect((await row((await save("h1", { ...from, slug, source })).id)).repository).toBeUndefined();

    const { id } = await save("h1", from);
    expect((await row(id)).repository).toBe("github.com/acme/tool");
    await save("h2", { ...from, source: shared.tidy });
    expect((await row(id)).repository).toBeUndefined();
    expect((await t.mutation(internal.workflows.stampRepositories, { flows: [{ id, slug: "onefix", repository: "github.com/acme/tool" }], dry: false })).flows[0]).toMatchObject({ after: null, note: "runs in any repository" });
  });

  test("the stamp is a dry run unless told, writes once, and a second run changes nothing", async () => {
    const { t, save, row } = await world();
    const { id } = await save("h1", { library: "switch" });
    const loose = await save("h1", { slug: "loose", save: undefined });
    const flows = [{ id, slug: "onefix", repository: "github.com/Acme/Product" }, { id: loose.id, slug: "loose", repository: "github.com/acme/product" }];
    const stamp = (dry?: boolean) => t.mutation(internal.workflows.stampRepositories, { flows, ...(dry === undefined ? {} : { dry }) });
    const first = await row(id);
    expect((await stamp()).flows).toEqual([{ slug: "onefix", before: null, after: "github.com/acme/product", note: "would set" }, { slug: "loose", before: null, after: null, note: "not a library flow" }]);
    expect(await row(id)).toEqual(first);
    expect((await stamp(false)).flows[0]).toMatchObject({ before: null, note: "set" });
    const stamped = await row(id);
    expect(stamped).toEqual({ ...first, repository: "github.com/acme/product" });
    expect((await stamp(false)).flows[0]).toEqual({ slug: "onefix", before: "github.com/acme/product", after: "github.com/acme/product", note: "kept" });
    expect(await row(id)).toEqual(stamped);
    expect((await row(loose.id)).repository).toBeUndefined();
  });
});
