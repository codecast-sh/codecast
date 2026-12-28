// Claude Code refuses to continue a session on another account than it started
// on, and offers a copy. Two things follow for codecast: the copy may be taken
// by itself only where the person asked for that and both logins are saved
// here, and a copy taken in codecast's own pane is the same thread under a new
// session id, not a new conversation.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ACCOUNT_COPY_HOLD_REASON, answerAccountCopyDialog, followAccountCopy, isAccountCopyDialog, settleAccountCopyDialog, isCopyTitle, sessionOwner, type AccountCopyLaunch } from "./accountCopyResume.js";
import { writeProfileIndex } from "./ccAccounts.js";
import { fleetStatePath } from "./ccFleetState.js";
import { defaultConfigDir } from "./config/configDir.js";
import { isSessionPaneTracked, processSessionFile, registerManagedStartedSession, TEST_SCRATCH_DIRNAME } from "./daemon.js";
import { launchTokenLedger } from "./launchToken.js";
import type { RetryQueue } from "./retryQueue.js";
import type { SyncService } from "./syncService.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { blockAt, functionBlock } from "./test-helpers/sourceRegion.js";
import { strictStub } from "./test-helpers/strictStub.js";
import { classifyTmuxLiveState, extractTmuxLiveRegion } from "./tmuxPaneState.js";

const pane = (name: string) => fs.readFileSync(new URL(`./__fixtures__/claude-panes/${name}.txt`, import.meta.url), "utf8");
const REFUSED = pane("resume-other-account");
const CONFIRM = pane("resume-other-account-copy");

const isolated = isolateCodecastDir("account-copy-");
const base = fs.mkdtempSync(path.join(os.tmpdir(), TEST_SCRATCH_DIRNAME + "-account-copy-"));
afterAll(() => {
  isolated.restore();
  fs.rmSync(base, { recursive: true, force: true });
});

const FIRST = "11111111-0000-4000-8000-000000000001";
const SECOND = "22222222-0000-4000-8000-000000000002";
const ownerRow = (sessionId: string, accountUuid: string) =>
  ({ type: "session-owner", accountUuid, organizationUuid: `org-${accountUuid}`, via: "login", sessionId });

let seq = 0;
function transcript(rows: (sessionId: string) => object[], dir = fs.mkdtempSync(path.join(base, "proj-"))) {
  const sessionId = `33333333-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, rows(sessionId).map((row) => JSON.stringify(row)).join("\n") + "\n");
  return { sessionId, file, dir };
}

beforeEach(() => writeProfileIndex({ profiles: { first: { uuid: FIRST }, second: { uuid: SECOND } } }));

describe("which screen is up", () => {
  test("both screens, and neither once something else is painted below", () => {
    expect(isAccountCopyDialog(REFUSED)).toBe(true);
    expect(isAccountCopyDialog(CONFIRM)).toBe(true);
    expect(isAccountCopyDialog(`${REFUSED}\n❯ \n`)).toBe(false);
    expect(isAccountCopyDialog("❯ This session belongs to another account\n\n● ok\n\n❯ ")).toBe(false);
  });
});

describe("the owner a transcript records", () => {
  test("the last row wins, wherever it sits in a large file", async () => {
    const filler = { type: "user", message: { role: "user", content: "é".repeat(700_000) } };
    const { file } = transcript((id) => [ownerRow(id, FIRST), filler, ownerRow(id, SECOND), filler, filler]);
    expect(await sessionOwner(file)).toBe(SECOND);
  });

  test("words about an owner are not an owner", async () => {
    const { file } = transcript(() => [{ type: "user", message: { role: "user", content: '{"type":"session-owner","accountUuid":"x"}' } }]);
    expect(await sessionOwner(file)).toBeUndefined();
  });
});

describe("answering by itself", () => {
  const launch = (over: Partial<AccountCopyLaunch> = {}): AccountCopyLaunch => {
    const { sessionId, file } = transcript((id) => [ownerRow(id, FIRST)]);
    return { enabled: true, sessionId, jsonlPath: file, account: "second", accountPrefix: "", ...over };
  };
  async function rowsPressed(screen: string, over: Partial<AccountCopyLaunch> = {}) {
    const pressed: string[] = [];
    const answered = await answerAccountCopyDialog(screen, launch(over), async (isRow) => {
      pressed.push(...screen.split("\n").filter(isRow).map((row) => row.replace(/^\s*❯?\s*/, "")));
      return true;
    });
    expect(answered).toBe(pressed.length > 0);
    return pressed;
  }

  test("takes the copy, then confirms it", async () => {
    expect(await rowsPressed(REFUSED)).toEqual(["Copy to your current account and continue"]);
    expect(await rowsPressed(CONFIRM)).toEqual(["Continue"]);
    expect(await rowsPressed(REFUSED.replace("Copy to your current account", "Copy to a@example.com"))).toEqual(["Copy to a@example.com and continue"]);
  });

  test.each<[string, Partial<AccountCopyLaunch>]>([
    ["the setting is off", { enabled: false }],
    ["the launch used the machine's own login", { account: undefined }],
    ["the launch account is not saved here", { account: "gone" }],
    ["the launch was a provider profile", { account: "+fleet", accountPrefix: ". /x/claude-profile-a.sh && " }],
    ["the session already belongs to the launch account", { account: "first" }],
    ["the transcript cannot be read", { jsonlPath: path.join(base, "missing.jsonl") }],
  ])("presses nothing when %s", async (_why, over) => {
    expect(await rowsPressed(REFUSED, over)).toEqual([]);
    expect(await rowsPressed(CONFIRM, over)).toEqual([]);
  });

  test("presses nothing for an owner that is not a saved login", async () => {
    const { file } = transcript((id) => [ownerRow(id, "99999999-0000-4000-8000-000000000009")]);
    expect(await rowsPressed(REFUSED, { jsonlPath: file })).toEqual([]);
  });

  test("presses nothing when either login was lent from an account pool", async () => {
    writeProfileIndex({ profiles: { first: { uuid: FIRST, pool_share_id: "s" }, second: { uuid: SECOND } } });
    expect(await rowsPressed(REFUSED)).toEqual([]);
    writeProfileIndex({ profiles: { first: { uuid: FIRST }, second: { uuid: SECOND, pool_share_id: "s" } } });
    expect(await rowsPressed(REFUSED)).toEqual([]);
  });

  test("a launch on the shared store is the account that store carries", async () => {
    const accountPrefix = `. '${path.join(defaultConfigDir(), "cc-fleet.env")}'; `;
    const state = fleetStatePath();
    fs.mkdirSync(path.dirname(state), { recursive: true });
    fs.writeFileSync(state, JSON.stringify({ profile: "second", via: "token", expires_at: Date.now() + 1e7, written_at: 0 }));
    expect(await rowsPressed(REFUSED, { account: "+fleet", accountPrefix })).toHaveLength(1);
    fs.rmSync(state);
    expect(await rowsPressed(REFUSED, { account: "+fleet", accountPrefix })).toEqual([]);
  });
});

describe("the resume loop", () => {
  const daemon = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
  const resume = functionBlock(daemon, "autoResumeSessionInner").text;
  const loop = blockAt(resume, resume.indexOf("    while (Date.now() - startTime < maxPollMs)")).text;

  async function poll(enabled: boolean, over: Record<string, unknown> = {}) {
    const asked: boolean[] = [];
    const deps: Record<string, unknown> = {
      opts: undefined, tmuxSession: "target", agentType: "claude", shortId: "sid", sessionId: "sid", content: "hello", fatalErrors: [], promptPattern: /[❯›]/,
      jsonlPath: "/t.jsonl", resumeAccount: "second", resumeAccountPrefix: "", forkFromSessionId: undefined,
      readConfig: () => ({ claude_account_copy_auto: enabled }),
      tmuxExec: async () => ({ stdout: REFUSED }), selectHighlightedOption: async () => true,
      isAccountCopyDialog,
      answerAccountCopyDialog: async (_pane: string, l: AccountCopyLaunch) => { asked.push(l.enabled); return l.enabled && asked.length < 2; },
      isClaudeBypassWarning: () => false, classifyTmuxLiveState, extractTmuxLiveRegion, parseInteractivePrompt: () => ({ options: [] }),
      InputBlockedError: class extends Error {}, isCodexUpdateDialog: () => false, isMachineDeliveredMessage: () => false,
      isClaudeIdleResumeDialog: () => false, isDeliveryVerdict: () => true, parsePollMessage: () => null, isAgentLoginScreen: () => false, isClaudeOnboardingScreen: () => false, holdScreen: (pane: string) => pane, logDelivery: () => {},
      ...over,
    };
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`async function run() { const startTime = Date.now(), maxPollMs = 2000; let ready = false; ${loop} }`);
    const run = new Function(...Object.keys(deps), `${js}; return run;`)(...Object.values(deps));
    await expect(run()).rejects.toThrow("human answer");
    return asked;
  }

  test("reads again after an answer, and asks the person when there is none", async () => {
    expect(await poll(true)).toEqual([true, true]);
    expect(await poll(false)).toEqual([false]);
  });

  test("leaves a fork and a person's own answer alone", async () => {
    expect(await poll(true, { forkFromSessionId: "parent" })).toEqual([]);
  });
});

describe("following the copy", () => {
  const TMUX = "cc-claude-accountcopy";
  const CONV = "convOriginal";
  const turn = (sessionId: string, uuid: string, forkedFrom?: string) => ({
    parentUuid: null, isSidechain: false, type: "user", cwd: base, sessionId, uuid, timestamp: "2026-12-01T10:00:00.000Z",
    message: { role: "user", content: "hello from a scratch test" },
    ...(forkedFrom ? { forkedFrom: { sessionId: forkedFrom, messageUuid: uuid } } : {}),
  });

  function copied(copyOwner = SECOND) {
    const original = transcript((id) => [ownerRow(id, FIRST), turn(id, "u1")]);
    const copy = transcript((id) => [
      ownerRow(id, copyOwner),
      { type: "api-request-route", provider: "firstParty", sessionId: id },
      turn(id, "u1", original.sessionId),
      { type: "custom-title", customTitle: "Fix the parser (Branch)", sessionId: id },
    ], original.dir);
    registerManagedStartedSession(CONV, original.sessionId, TMUX);
    const token = launchTokenLedger().issue(TMUX, original.sessionId);
    return { original, copy, token };
  }
  // The original's messages were written by hand; Claude Code 2.1.348 wrote the copy. Ids and paths are replaced.
  function recorded() {
    const dir = fs.mkdtempSync(path.join(base, "proj-"));
    const [original, copy] = ["original", "copy"].map((name) => {
      const text = fs.readFileSync(new URL(`./__fixtures__/claude-account-copy/${name}.jsonl`, import.meta.url), "utf8");
      const { sessionId } = JSON.parse(text.slice(0, text.indexOf("\n"))) as { sessionId: string };
      const file = path.join(dir, `${sessionId}.jsonl`);
      fs.writeFileSync(file, text);
      return { sessionId, file, dir };
    });
    registerManagedStartedSession(CONV, original.sessionId, TMUX);
    return { original, copy, token: launchTokenLedger().issue(TMUX, original.sessionId) };
  }
  const claimFile = (sessionId: string) => {
    const dir = path.join(defaultConfigDir(), "session-registry");
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${sessionId}.json`);
  };
  function claim(sessionId: string, launch_token: string) {
    fs.writeFileSync(claimFile(sessionId), JSON.stringify({ pid: 1, ts: Date.now() / 1000, launch_token }));
  }
  /** The claim as the SessionStart hook writes it: from its own process, which a busy daemon's event loop cannot hold back. */
  function claimLater(sessionId: string, launch_token: string, seconds: number) {
    const file = claimFile(sessionId);
    const body = JSON.stringify({ pid: 1, ts: Date.now() / 1000 + seconds, launch_token });
    return Bun.spawn(["sh", "-c", 'sleep "$1" && printf %s "$2" > "$3.tmp" && mv "$3.tmp" "$3"', "sh", String(seconds), body, file]).exited;
  }

  async function pass(copy: { file: string; sessionId: string }, originalId: string) {
    const created: unknown[] = [];
    const titles: string[] = [];
    const sentTo = new Set<string>();
    const ids = new Set<string | undefined>();
    const cache: Record<string, string> = { [originalId]: CONV };
    const titleCache: Record<string, string> = { [originalId]: "Fix the parser" };
    const sync = strictStub<SyncService>("SyncService", {
      createConversation: async (params) => { created.push(params); return "convNew"; },
      offloadImages: async () => {},
      noteFolderDrift: () => {},
      markInteractive: async () => {},
      updateAgentTitle: async (_id: string, title: string) => { titles.push(title); },
      addMessages: (async (params: { conversationId: string; messages: { messageUuid?: string }[] }) => {
        sentTo.add(params.conversationId);
        for (const message of params.messages) ids.add(message.messageUuid);
        return { inserted: params.messages.length, ids: [] };
      }) as unknown as SyncService["addMessages"],
    });
    const queue = strictStub<RetryQueue>("RetryQueue", { getPendingOperations: () => [], hasPendingConversation: () => false, add: (() => "op") as RetryQueue["add"] });
    const run = () => processSessionFile(copy.file, copy.sessionId, "/nowhere/demo", sync, "user123", undefined, cache, queue, {}, titleCache, () => {});
    await run();
    fs.appendFileSync(copy.file, JSON.stringify({ ...turn(copy.sessionId, "u2"), message: { role: "user", content: "next" } }) + "\n");
    await run();
    return { created, titles, sentTo: [...sentTo], ids: [...ids], conversation: cache[copy.sessionId], title: titleCache[copy.sessionId] };
  }

  afterEach(() => launchTokenLedger().retirePane(TMUX));

  test("a copy taken in codecast's pane is the same conversation, pane and title", async () => {
    const { original, copy, token } = copied();
    claim(copy.sessionId, token);
    const seen = await pass(copy, original.sessionId);
    expect(seen).toEqual({ created: [], titles: [], sentTo: [CONV], ids: ["u1", "u2"], conversation: CONV, title: "Fix the parser" });
    expect(isSessionPaneTracked(copy.sessionId)).toBe(true);
    expect(isSessionPaneTracked(original.sessionId)).toBe(false);
  }, 90_000);

  test("a copy Claude Code wrote sends its messages under the ids the thread already has", async () => {
    const { original, copy, token } = recorded();
    const before = await pass(original, original.sessionId);
    expect(before.ids).toHaveLength(9);
    claim(copy.sessionId, token);
    const after = await pass(copy, original.sessionId);
    expect(after).toMatchObject({ created: [], sentTo: [CONV], ids: before.ids });
  }, 90_000);

  test("two callers following the same copy rebind once", async () => {
    const { original, copy, token } = copied();
    claim(copy.sessionId, token);
    const panes = new Map([[original.sessionId, TMUX]]);
    const rebinds: string[] = [];
    const deps = {
      conversations: { [original.sessionId]: CONV }, titles: { [original.sessionId]: "Fix the parser" },
      paneOf: (id: string) => panes.get(id),
      rebind: (from: string) => { rebinds.push(from); panes.delete(from); },
    };
    const both = await Promise.all([followAccountCopy(copy.file, copy.sessionId, deps), followAccountCopy(copy.file, copy.sessionId, deps)]);
    expect(rebinds).toEqual([original.sessionId]);
    expect(both.filter(Boolean)).toEqual([CONV]);
  }, 90_000);

  test("a claim that lands after the transcript is waited for", async () => {
    const { original, copy, token } = copied();
    const claimed = claimLater(copy.sessionId, token, 1);
    expect((await pass(copy, original.sessionId)).conversation).toBe(CONV);
    expect(await claimed).toBe(0);
  }, 90_000);

  test.each([
    ["a copy taken in someone's own terminal", SECOND, ""],
    ["a /branch, which stays on the same account", FIRST, "pane"],
  ])("%s is a new conversation", async (_what, owner, who) => {
    const { original, copy, token } = copied(owner);
    claim(copy.sessionId, who && token);
    const seen = await pass(copy, original.sessionId);
    expect(seen.created).toHaveLength(1);
    expect(seen.conversation).not.toBe(CONV);
    expect(isSessionPaneTracked(original.sessionId)).toBe(true);
  }, 90_000);
});

test("only the copy's own suffix on the same title is ignored", () => {
  expect(isCopyTitle("Fix the parser", "Fix the parser (Branch)")).toBe(true);
  expect(isCopyTitle("Fix the parser (Branch)", "Fix the parser (Branch 2)")).toBe(true);
  expect(isCopyTitle("", "Anything (Branch)")).toBe(true);
  expect(isCopyTitle("Fix the parser", "Ship the parser")).toBe(false);
  expect(isCopyTitle(undefined, "Fix the parser (Branch)")).toBe(false);
});

describe("a message delivered to a pane already showing the dialog", () => {
  const PROMPT = "❯ \n";
  class Held extends Error {
    constructor(readonly reason: string, readonly screen: string) { super(reason); }
  }

  function setup(enabled: boolean, over: { transcript?: boolean; followTimesOut?: boolean; copy?: boolean; after?: string; account?: string; fleetStore?: string; projectPath?: string } = {}) {
    const original = transcript((id) => [ownerRow(id, FIRST)]);
    const copyId = "44444444-0000-4000-8000-000000000009";
    const events: string[] = [];
    const logs: string[] = [];
    const projects: (string | undefined)[] = [];
    let screen = REFUSED;
    let paneSession = original.sessionId;
    const deps = {
      target: "cc-claude-pane", enabled, skip: false, conversationId: "convA",
      tmuxExec: async (args: string[]) => {
        if (args[0] === "capture-pane") return { stdout: screen };
        return { stdout: `${paneSession}\t${over.account ?? "second"}\t${over.projectPath ?? base}\t${over.fleetStore ?? ""}\n` };
      },
      press: async (_target: string, isRow: (line: string) => boolean) => {
        const row = screen.split("\n").find(isRow);
        events.push(`pressed ${row?.replace(/^\s*❯?\s*/, "")}`);
        screen = screen === REFUSED ? CONFIRM : (over.after ?? PROMPT);
        if (screen === PROMPT && over.copy !== false) fs.writeFileSync(path.join(original.dir, `${copyId}.jsonl`), "{}\n");
        return true;
      },
      findTranscript: async () => (over.transcript === false ? null : { path: original.file }),
      follow: async (file: string, sessionId: string, projectPath?: string) => {
        events.push(`followed ${path.basename(file)} as ${sessionId}`);
        projects.push(projectPath);
        if (over.followTimesOut) return undefined;
        paneSession = sessionId;
        return "convA";
      },
      log: (line: string) => logs.push(line),
      hold: (reason: string, shown: string) => new Held(reason, shown),
      pollMs: 5, waitMs: 80,
    };
    return { deps, events, logs, original, copyId, projects };
  }

  test("with the setting on it answers both screens, follows the copy, then lets the message in", async () => {
    const { deps, events, logs, copyId } = setup(true);
    await settleAccountCopyDialog(deps);
    expect(events).toEqual([
      "pressed Copy to your current account and continue",
      "pressed Continue",
      `followed ${copyId}.jsonl as ${copyId}`,
    ]);
    expect(logs.some((line) => /answered the other-account dialog/.test(line))).toBe(true);
  });

  test("with the setting off it presses nothing, holds the send with a reason and logs it", async () => {
    const { deps, events, logs } = setup(false);
    const held = await settleAccountCopyDialog(deps).catch((e) => e);
    expect(held).toBeInstanceOf(Held);
    expect(held.reason).toBe(ACCOUNT_COPY_HOLD_REASON);
    expect(ACCOUNT_COPY_HOLD_REASON).toBe("waiting on the other-account dialog");
    expect(held.screen).toBe(REFUSED);
    expect(events).toEqual([]);
    expect(logs.some((line) => /claude_account_copy_auto is off/.test(line))).toBe(true);
  });

  test("a copy that is not followed within the wait holds that delivery", async () => {
    const { deps } = setup(true, { followTimesOut: true });
    const held = await settleAccountCopyDialog(deps).catch((e) => e);
    expect(held).toBeInstanceOf(Held);
  });

  test("a session that carries on under its own id lets the message in without waiting out the follow", async () => {
    const { deps, original } = setup(true, { copy: false, followTimesOut: true });
    // Another session of the same project, already writing before the dialog was answered.
    fs.writeFileSync(path.join(original.dir, "55555555-0000-4000-8000-000000000001.jsonl"), "{}\n");
    await settleAccountCopyDialog({ ...deps, waitMs: 60_000, settleMs: 20 });
  });

  test("a session on its own id whose prompt is not idle holds that delivery", async () => {
    const { deps } = setup(true, { copy: false, after: "✶ Working… (5s)\n❯ \n" });
    const held = await settleAccountCopyDialog(deps).catch((e) => e);
    expect(held).toBeInstanceOf(Held);
  });

  test("a pane without the dialog, and a session without a transcript, are left to the usual guard", async () => {
    const { deps, events } = setup(true);
    await settleAccountCopyDialog({ ...deps, tmuxExec: async () => ({ stdout: PROMPT }) });
    const none = setup(true, { transcript: false });
    await settleAccountCopyDialog(none.deps);
    expect([...events, ...none.events]).toEqual([]);
  });

  test("a pane with no project path follows the copy without inventing one from the transcript folder", async () => {
    const { deps, projects } = setup(true, { projectPath: "" });
    await settleAccountCopyDialog(deps);
    expect(projects).toEqual([undefined]);
    const known = setup(true);
    await settleAccountCopyDialog(known.deps);
    expect(known.projects).toEqual([base]);
  });

  test("a pane stamped +fleet is answered only when its launch is known to have sourced the shared store", async () => {
    const state = fleetStatePath();
    fs.mkdirSync(path.dirname(state), { recursive: true });
    fs.writeFileSync(state, JSON.stringify({ profile: "second", via: "token", expires_at: Date.now() + 1e7, written_at: 0 }));
    const profile = setup(true, { account: "+fleet", fleetStore: "" });
    await settleAccountCopyDialog(profile.deps);
    expect(profile.events).toEqual([]);
    const other = setup(true, { account: "+fleet", fleetStore: "0" });
    await settleAccountCopyDialog(other.deps);
    expect(other.events).toEqual([]);
    const fleet = setup(true, { account: "+fleet", fleetStore: "1" });
    await settleAccountCopyDialog(fleet.deps);
    expect(fleet.events[0]).toBe("pressed Copy to your current account and continue");
    fs.rmSync(state);
  });

  test("the daemon makes this one call at the delivery site", () => {
    const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
    expect(source.match(/settleAccountCopyDialog\(/g)?.length).toBe(1);
  });

  test("the daemon records the launch's store on both launch sites and hands the copy the live title cache", () => {
    const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
    expect(source.match(/FLEET_STORE_OPTION/g)?.length).toBeGreaterThanOrEqual(3);
    expect(source).toMatch(/titleCacheRef = titleCache;/);
    const call = source.split("\n").find((line) => line.startsWith("const settleCopyDialog"))!;
    expect(call).toContain("titleCacheRef");
  });

  test("a resumed pane is stamped with its project path as a fresh launch is", () => {
    const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
    const resume = source.slice(source.indexOf("async function autoResumeSessionInner("));
    const stamps = resume.slice(0, resume.indexOf('"@codecast_session_id", sessionId)') + 4000);
    expect(stamps).toContain('"@codecast_project_path", cwd');
  });
});
