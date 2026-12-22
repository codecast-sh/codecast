import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createIsRunning, type LivenessDeps } from "./temporaryLiveness.js";
import { RECENT_WRITE_MS, createRemover } from "./temporaryLocalFiles.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-liveness-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const ID = "11111111-2222-4333-8444-555555555555";
const registry = path.join(scratch, "app-server-threads.json");

function check(deps: Partial<LivenessDeps> = {}) {
  return createIsRunning({ claudeAlive: () => false, psLines: async () => "", codexRegistryFile: () => registry, ...deps });
}
const register = (threadId: string) => fs.writeFileSync(registry, JSON.stringify({ "conversation-1": { threadId, updatedAt: Date.now() } }));

describe("the real running check", () => {
  test("a Claude process, or the id on a command line, counts", async () => {
    expect(await check({ claudeAlive: (id) => id === ID })(ID)).toBe(true);
    expect(await check({ psLines: async () => `codex resume ${ID}\nvim notes.md` })(ID)).toBe(true);
    expect(await check({ psLines: async () => "codex\nvim notes.md" })(ID)).toBe(false);
  });

  test("a Codex app-server thread the daemon holds counts though no process carries its id", async () => {
    fs.rmSync(registry, { force: true });
    expect(await check()(ID)).toBe(false);
    register(ID.toUpperCase());
    expect(await check()(ID)).toBe(true);
    register("99999999-8888-4777-8666-555555555555");
    expect(await check()(ID)).toBe(false);
    fs.writeFileSync(registry, "{ not json");
    expect(await check()(ID)).toBe(false);
  });

  test("a Codex rollout of a registered thread is waited on by the cleanup, and goes once the thread is dropped", async () => {
    const codex = path.join(scratch, "codex-home");
    const file = path.join(codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${ID}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{}\n");
    const old = new Date(Date.now() - 2 * RECENT_WRITE_MS);
    fs.utimesSync(file, old, old);
    const remover = () => createRemover({ claudeConfigDirs: () => [], codexHome: () => codex, isRunning: check() });
    register(ID);
    expect(await remover().remove(ID)).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(registry);
    expect(await remover().remove(ID)).toEqual([expect.objectContaining({ agent: "codex", action: "deleted" })]);
  });
});
