import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { codecastPath } from "./codecastDir.js";
import { functionBlock } from "./test-helpers/sourceRegion";
import { matchStartedConversation } from "./sessionProcessMatcher";
import * as localMap from "./localConversationMap.js";

// A started session is matched to its transcript by the pane its process runs in, or by the id it was assigned. The folder alone is a guess
// (nobody saw the process in the pane), and a guess is written to guessed-links.json before the link to conversations.json and the server.
const isolated = isolateCodecastDir("daemon-guessed-");
afterAll(() => isolated.restore());
const source = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");

const A = "aaaaaaaa-1111-4222-8333-444444444444";
const T = "conv-temporary";
const marks = () => path.join(isolated.dir, "guessed-links.json");

interface World { proc: unknown; pane: string | null; tmux: string | null; started: Map<string, any>; events: string[] }
function build(w: World) {
  const deps: Record<string, unknown> = {
    startedSessionTmux: w.started, matchStartedConversation, triggerRunTaskId: () => undefined,
    findSessionProcess: async () => w.proc, sessionProcessCache: new Map(w.tmux ? [[A, { tmuxTarget: `${w.tmux}:0.0` }]] : []),
    findTmuxPaneForTty: async () => w.pane, cacheSessionProcess: () => {}, log: () => {}, __lcm: localMap,
    saveConversationCache: () => { w.events.push(`save:${fs.existsSync(marks()) ? "marked" : "unmarked"}`); },
    getGitInfo: async () => undefined, pushSessionIdBinding: async () => { w.events.push(`push:${fs.existsSync(marks()) ? "marked" : "unmarked"}`); }, registerManagedStartedSession: () => {},
    stopManagedSessionHeartbeat: () => {}, deleteStartedSession: (id: string) => w.started.delete(id),
  };
  const code = ["matchStartedStub", "adoptStartedStub"].map((name) => functionBlock(source, name).text).join("\n").replaceAll('import("./localConversationMap.js")', "Promise.resolve(__lcm)");
  return new Function(...Object.keys(deps), new Bun.Transpiler({ loader: "ts" }).transformSync(code) + "\nreturn { matchStartedStub, adoptStartedStub };")(...Object.values(deps));
}
const world = (extra: Partial<World> = {}): World => ({ proc: null, pane: null, tmux: null, events: [], started: new Map([[T, { agentType: "codex", tmuxSession: "cc-codex-t", projectPath: "/repo", startedAt: Date.now() - 60_000 }]]), ...extra });
beforeEach(() => fs.rmSync(marks(), { force: true }));

async function link(w: World) {
  const api = build(w);
  const match = await api.matchStartedStub("codex", A, "/repo");
  if (match) await api.adoptStartedStub("codex", match.conversationId, A, "/repo", {});
  return match;
}

describe("matchStartedStub", () => {
  test("a folder-only match is a guess: it is recorded before the cache is saved and before the server is told", async () => {
    const w = world();
    expect(await link(w)).toEqual({ conversationId: T });
    expect(localMap.guessedLinkState(A, T)).toBe("guessed");
    expect(w.events).toEqual(["save:marked", "push:marked"]);
  });

  test("a match by the pane the process runs in is proven: nothing is recorded", async () => {
    const w = world({ proc: { tty: "ttys001" }, pane: "cc-codex-t:0.0" });
    expect(await link(w)).toEqual({ conversationId: T });
    expect(fs.existsSync(marks())).toBe(false);
    expect(w.events).toEqual(["save:unmarked", "push:unmarked"]);
  });

  test("a match by the id the session was assigned is proven: nothing is recorded", async () => {
    const w = world({ started: new Map([[T, { agentType: "codex", tmuxSession: "cc-codex-t", projectPath: "/elsewhere", startedAt: Date.now() - 60_000, sessionId: A }]]) });
    expect(await link(w)).toEqual({ conversationId: T });
    expect(fs.existsSync(marks())).toBe(false);
  });

  test("a guess that cannot be recorded makes no link at all", async () => {
    fs.writeFileSync(marks(), "{ not json");
    const w = world();
    expect(await link(w)).toBeNull();
    expect(w.events).toEqual([]);
    expect(fs.readFileSync(marks(), "utf-8")).toBe("{ not json");
  });
});

describe("the other guessing writers record before they link", () => {
  test("discoverAndLinkSession marks a lone new transcript before it links it, and links no pane-matched one through the mark", () => {
    const block = functionBlock(source, "discoverAndLinkSession").text;
    const mark = block.indexOf("markGuessedLink(candidates[0]");
    expect(mark).toBeGreaterThan(0);
    expect(block.indexOf("linkedSessionId = candidates[0]")).toBe(-1);
    expect(block.indexOf("await link(linkedSessionId, \"JSONL discovery\")")).toBeGreaterThan(mark);
    expect(block.slice(0, mark)).toContain("candidates.length === 1 && !foundInOtherTmux");
  });

  test("the OpenCode folder match marks before it writes the cache or tells the server", () => {
    const at = source.indexOf("markGuessedLink(sessionId, matchedStartedConversation!)");
    expect(at).toBeGreaterThan(0);
    const cacheWrite = source.indexOf("conversationCache[sessionId] = conversationId;", at);
    expect(cacheWrite).toBeGreaterThan(at);
    expect(cacheWrite - at).toBeLessThan(600);
    expect(source.indexOf("pushSessionIdBinding(conversationId, sessionId, cwd", at)).toBeGreaterThan(at);
  });

  test("a daemon holds exactly these three writers of a guess, and the restore writes its own in conversationCacheRestore", () => {
    expect(source.match(/markGuessedLink\(/g)?.length).toBe(3);
    expect(readFileSync(new URL("./conversationCacheRestore.ts", import.meta.url), "utf8")).toContain("markGuessedLink(row.session_id, row.conversation_id)");
  });
});
