import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { importSource, pushComment, pushNewTask, pushTask, reconcileSources } from "./issueSync";

// Built at runtime: a credential-shaped literal trips secret scanners.
const TOKEN = ["ghp", "_SECRETTOKEN123"].join("");

describe("a sync error never carries the connection's token", () => {
  const realFetch = globalThis.fetch;
  const realError = console.error;
  let logged: string[];

  beforeEach(() => {
    logged = [];
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    // A transport error that echoes the credential, as a library or proxy might.
    globalThis.fetch = (async () => {
      throw new Error(`connect failed: Authorization: ${TOKEN} at https://api.linear.app/graphql`);
    }) as any;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.error = realError;
  });

  const connected = (extra: Record<string, unknown> = {}) => ({
    runAction: async () => ({ ok: true, token: TOKEN }),
    runMutation: async (_fn: any, args: any) => {
      mutations.push(args);
    },
    ...extra,
  });
  let mutations: any[];
  beforeEach(() => {
    mutations = [];
  });

  const expectClean = (...texts: unknown[]) => {
    for (const text of [...texts, ...logged, JSON.stringify(mutations)]) expect(String(text)).not.toContain("SECRETTOKEN");
  };

  test("pushTask", async () => {
    const info = {
      external: { provider: "linear", id: "i", identifier: "LIN-1", team_id: "t" },
      title: "x",
      labels: [],
      assignee_emails: [],
      user_id: "u",
      team_id: "tm",
    };
    const res = await (pushTask as any)._handler(connected({ runQuery: async () => info }), { task_id: "t1", fields: ["title"] });
    expect(res.error).toContain("connect failed");
    expect(mutations[0].error).toContain("connect failed");
    expectClean(res.error);
  });

  test("pushComment", async () => {
    const info = { text: "hi", external: { provider: "linear", id: "i", identifier: "LIN-1" }, user_id: "u", team_id: "tm" };
    const res = await (pushComment as any)._handler(connected({ runQuery: async () => info }), { comment_id: "c1" });
    expect(res.error).toContain("connect failed");
    expectClean(res.error);
  });

  test("pushNewTask", async () => {
    const info = {
      source: { provider: "linear", kind: "linear_team", external_id: "team_1" },
      title: "x",
      description: "",
      status: "open",
      priority: "none",
      labels: [],
      user_id: "u",
      team_id: "tm",
    };
    const res = await (pushNewTask as any)._handler(connected({ runQuery: async () => info }), { task_id: "t1" });
    expect(res.error).toContain("connect failed");
    expectClean(res.error);
  });

  test("a pull, from an import and from the reconcile, stores and logs the message without the token", async () => {
    const source = { _id: "src1", provider: "linear", kind: "linear_team", external_id: "team_1", user_id: "u", team_id: "tm" };
    const imported = await (importSource as any)._handler(connected({ runQuery: async () => source }), { source_id: "src1" });
    expect(imported.error).toContain("connect failed");
    expectClean(imported.error);
    expect(mutations[0].error).toContain("connect failed");

    mutations = [];
    logged = [];
    await (reconcileSources as any)._handler(connected({ runQuery: async () => [source] }), {});
    expect(mutations[0].error).toContain("connect failed");
    expectClean();
  });

  test("an error with no token in it passes through as the same error, so nothing else about a pull changes", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("network down");
    }) as any;
    const source = { _id: "src1", provider: "linear", kind: "linear_team", external_id: "team_1", user_id: "u", team_id: "tm" };
    const res = await (importSource as any)._handler(connected({ runQuery: async () => source }), { source_id: "src1" });
    expect(res.error).toBe("network down");
  });
});
