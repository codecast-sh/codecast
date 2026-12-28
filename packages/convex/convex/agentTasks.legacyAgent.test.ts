// What an update or add refuses once the trigger's definition is read in, and what a stored trigger keeps doing.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";
import { triggerAgentRefusal, triggerClientOf } from "@codecast/shared/contracts/triggerAgent";

setDefaultTimeout(60_000);

describe("the definition counts when a trigger is updated or added", () => {
  test("an update to codex on a trigger with a read-only definition is refused, with the definition's name", async () => {
    const w = await pinWorld([]);
    await w.t.mutation(api.agentDefinitions.upsert, { api_token: TOKEN, name: "auditor", description: "d", mode: "propose" });
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: undefined, agent_definition: "auditor" })));
    await expect(w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, agent_type: "codex" })).rejects.toThrow(/definition "auditor" is read-only/);
    expect((await w.row(id)).agent_type).toBeUndefined();
    await w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, agent_type: "claude" });
  });

  test("pointing a trigger at a read-only definition is refused on a client that cannot fence, and a definition that names codex counts", async () => {
    const w = await pinWorld([]);
    await w.t.mutation(api.agentDefinitions.upsert, { api_token: TOKEN, name: "auditor", description: "d", mode: "propose" });
    await w.t.mutation(api.agentDefinitions.upsert, { api_token: TOKEN, name: "coder", description: "d", agent: "codex", mode: "propose" });
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: "gemini" })));
    await expect(w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, agent_definition: "auditor" })).rejects.toThrow(/cannot be fenced read-only/);
    const free = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-2", agent_type: undefined })));
    await expect(w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: free, agent_definition: "coder" })).rejects.toThrow(/codex runs cannot be fenced read-only/);
  });

  test("a stored codex trigger with a read-only definition keeps taking edits that do not touch what it runs, and is refused the ones that do", async () => {
    const w = await pinWorld([]);
    await w.t.mutation(api.agentDefinitions.upsert, { api_token: TOKEN, name: "auditor", description: "d", mode: "propose" });
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: "codex", agent_definition: "auditor", cc_account: undefined })));
    await w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, title: "renamed" });
    expect((await w.row(id)).title).toBe("renamed");
    // Nothing says the definition was read-only when the trigger was armed, so a write that names its agent or pin is not
    // the legacy row and is refused.
    await expect(w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, cc_account: "" })).rejects.toThrow(/cannot be fenced read-only/);
  });

  test("a trigger that stores exactly codex and was armed read-only takes an edit of something else, and one that stores it another way is refused", async () => {
    const w = await pinWorld([]);
    const at = (short_id: string, agent_type: string) => w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id, agent_type, mode: "propose", cc_account: "work" })));
    const legacy = await at("tr-1", "codex");
    await w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: legacy, cc_account: "" });
    expect((await w.row(legacy)).cc_account).toBeUndefined();
    await expect(w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: await at("tr-2", "Codex"), cc_account: "" })).rejects.toThrow(/cannot be fenced read-only/);
  });
});

describe("what a stored agent value runs as", () => {
  test("case, spaces and claude-code do not change the client, and a value naming none is not a client", () => {
    for (const v of ["Claude", " claude ", "Claude-Code", "CLAUDE_CODE", "cowork", "", undefined, null]) expect(triggerClientOf(v as any)).toBe("claude");
    expect(triggerClientOf("Codex")).toBe("codex");
    expect(triggerClientOf(" OpenCode ")).toBe("opencode");
    expect(triggerClientOf("gpt-5")).toBeNull();
  });

  test("only the agent stored as exactly codex and read-only when armed keeps going unfenced, and only an existing one", () => {
    const limits = { definition: { name: "d", mode: "propose", tools: ["Read"], disallowed_tools: ["Bash"] } };
    const stored = { agent_type: "codex", storedAgent: "codex", mode: "propose", existing: true };
    expect(triggerAgentRefusal(stored)).toBeNull();
    for (const spelled of ["Codex", "CODEX", " codex "]) expect(triggerAgentRefusal({ agent_type: spelled, storedAgent: spelled, mode: "propose", existing: true })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ ...stored, mode: "apply", definition: { name: "d", mode: "propose" } })).toContain("is read-only");
    expect(triggerAgentRefusal({ ...stored, definition: { name: "d", tools: ["Read"], disallowed_tools: ["Bash"] } })).toContain("takes no tool allowlist");
    expect(triggerAgentRefusal({ agent_type: "codex", mode: "propose", ...limits })).toContain("cannot be fenced read-only");
  });

  test("a definition's denied tools need a client that can deny them, whatever the row stored", () => {
    const denies = { name: "d", disallowed_tools: ["Bash"] };
    expect(triggerAgentRefusal({ agent_type: "codex", storedAgent: "codex", mode: "apply", existing: true, definition: denies })).toContain("takes no tool denylist");
    expect(triggerAgentRefusal({ agent_type: "opencode", mode: "apply", definition: denies })).toContain("takes no tool denylist");
    expect(triggerAgentRefusal({ agent_type: "claude", mode: "apply", definition: denies })).toBeNull();
  });

  // The exception is the row's own: a definition that picks codex is read-only now, and the row stores no agent.
  test("a definition that picks codex, or a row that stores another agent, never takes the exception, whatever client it derives", () => {
    const readOnly = { name: "d", agent: "codex", mode: "propose" };
    expect(triggerAgentRefusal({ agent_type: "codex", storedAgent: null, mode: "propose", existing: true, definition: readOnly })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "codex", storedAgent: "codex", mode: "propose", existing: true, definition: readOnly })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "codex", storedAgent: undefined, mode: "propose", existing: true })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "cursor", mode: "propose", existing: true })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "gemini", existing: true, definition: { tools: ["Read"] } })).toContain("takes no tool allowlist");
  });
});
