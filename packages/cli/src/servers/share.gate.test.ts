// A profile a conversation's extra server may not use is refused where the launch resolves it too, not only at
// admission: a resume that names no profile reads the one on the server's own row. The real router runs; the
// ledger says which server holds the conversation.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveClaudeProfile } from "../claudeProfileLaunch.js";
import { resolveCodexProfile } from "../codexProfileLaunch.js";
import { resolveOpencodeProfile } from "../opencodeProfileLaunch.js";
import { accountProblem, assertAccountShared, assertProfileShared, launchAccountOf, ProfileNotSharedError } from "../profileShared.js";
import { UndeliverableMessageError } from "../terminalHold.js";
import { LAB, serversHarness, WORK } from "../test-helpers/serversHarness.js";
import { accountGate, profileGate, routedSync } from "./boot.js";
import { ProfileInventoryPendingError, profileRefusal, type ShareSources } from "./shareOut.js";
import { writeServerStore } from "./store.js";

const h = serversHarness("share-gate-");
const entry = (o: typeof WORK, share?: string[]) => ({ url: o.url, auth_token: o.token, token_origin: o.url, site_url: o.url, token_site: o.url, user_id: o.user, ...(share ? { share } : {}) });
const store = (work?: string[]) => h.store({ servers: { work: entry(WORK, work), lab: entry(LAB) } });

function boot(work?: string[]) {
  h.boot(store(work));
  const routed = routedSync()!;
  routed.ledger.pin("sess-w", "conv-w", "work");
  routed.ledger.pin("sess-l", "conv-l", "lab");
  routed.ledger.pin("sess-d", "conv-d", "default");
  return routed;
}

describe("profileGate", () => {
  test("a conversation of the default server, an unknown one and a single-server machine are never gated", async () => {
    boot([]);
    expect(await profileGate("conv-d", "claude", "anything")).toBeNull();
    expect(await profileGate("conv-unpinned", "claude", "anything")).toBeNull();
    await expect(assertProfileShared("conv-d", "claude", "anything")).resolves.toBeUndefined();
    await expect(assertProfileShared(undefined, "claude", "anything")).resolves.toBeUndefined();
  });

  test("a conversation of a server not shared profiles is refused, and one shared them is refused only for a profile outside the inventory", async () => {
    boot(["models"]);
    expect(await profileGate("conv-w", "claude", "claude-go")).toContain("profiles are not shared with server work");
    expect(await profileGate("conv-l", "claude", "claude-go")).toContain("server lab");
    writeServerStore(store(["profiles"]), h.dir);
    // The machine holds no profile (explicit sources: the real collectors keep what another test file collected), so none is in the shared inventory.
    const none: ShareSources = { models: () => undefined, profiles: async () => ({ codex: { collected_at: 1, profiles: [] } }), capabilities: () => undefined, settings: () => undefined };
    expect(await profileGate("conv-w", "codex", "work", none)).toContain("not among the codex profiles this machine shares with server work");
  });

  test("assertProfileShared throws a terminal refusal, and the launch resolution of each agent asks it before it looks at the disk", async () => {
    boot(["models"]);
    await expect(assertProfileShared("conv-w", "claude", "claude-go")).rejects.toBeInstanceOf(ProfileNotSharedError);
    await expect(resolveClaudeProfile(null, "conv-w", { id: "claude-go" })).rejects.toBeInstanceOf(ProfileNotSharedError);
    await expect(resolveCodexProfile(null, "conv-w", { id: "work" })).rejects.toBeInstanceOf(ProfileNotSharedError);
    await expect(resolveOpencodeProfile(null, "conv-w", { id: "oc-one" })).rejects.toBeInstanceOf(ProfileNotSharedError);
    // A conversation with no profile launches as it did, and the default server's own is not gated.
    await expect(resolveClaudeProfile(null, "conv-w", null)).resolves.toBeNull();
    await expect(resolveClaudeProfile(null, "conv-d", null)).resolves.toBeNull();
  });

  test("the profile a resume reads from the server's own row is gated too", async () => {
    boot(["models"]);
    const row = { claude_profile: "claude-go", claude_profile_model: null };
    await expect(resolveClaudeProfile(null, "conv-w", undefined, row)).rejects.toBeInstanceOf(ProfileNotSharedError);
  });
});

describe("a server that is not stored", () => {
  test("a conversation pinned to a server this machine no longer holds is refused every profile, shared or not", async () => {
    const routed = boot(["profiles"]);
    routed.ledger.pin("sess-g", "conv-g", "ghost");
    expect(await profileGate("conv-g", "claude", "claude-go")).toContain("server ghost is not stored on this machine");
    expect(accountGate("conv-g")).toContain("not shared with server ghost");
  });
});

describe("profiles not collected yet", () => {
  const held: ShareSources = { models: () => undefined, profiles: async () => ({}), capabilities: () => undefined, settings: () => undefined };
  /** A clock that moves only when the wait sleeps, so a wait of any length runs at once. */
  const clock = () => { let t = 0; const sleeps: number[] = []; return { sleeps, now: () => t, sleep: async (ms: number) => { sleeps.push(ms); t += ms; } }; };

  test("the plain refusal throws a retryable error, not a refusal: an uncollected inventory is no answer, and a delivery that meets it is not undeliverable", async () => {
    boot(["profiles"]);
    const err = await profileRefusal("work", ["profiles"], held, "codex", "work").catch((e) => e);
    expect(err).toBeInstanceOf(ProfileInventoryPendingError);
    expect(err.agent).toBe("codex");
    expect(err).not.toBeInstanceOf(UndeliverableMessageError);
    // Once it is collected the same question has an answer: empty is "no", not "not yet".
    expect(await profileRefusal("work", ["profiles"], { ...held, profiles: async () => ({ codex: { collected_at: 1, profiles: [] } }) }, "codex", "work")).toContain("not among the codex profiles");
  });

  test("a launch that reads its profile off the conversation's row asks again until the inventory is there, then gets its answer", async () => {
    boot(["profiles"]);
    let asked = 0;
    const slow: ShareSources = { ...held, profiles: async () => (++asked < 4 ? {} : { codex: { collected_at: 1, profiles: [{ id: "work", models: [] }] } }) };
    const c = clock();
    expect(await profileGate("conv-w", "codex", "work", slow, c)).toBeNull();
    expect(asked).toBe(4);
    expect(c.sleeps).toHaveLength(3);
  });

  test("an inventory that never arrives is refused after the wait, naming it: the launch does not wait for ever", async () => {
    boot(["profiles"]);
    const c = clock();
    const why = await profileGate("conv-w", "codex", "work", held, { ...c, limitMs: 5_000 });
    expect(why).toContain("the codex profiles of this machine could not be read");
    expect(why).toContain("server work");
    expect(c.now()).toBeGreaterThanOrEqual(5_000);
    expect(c.now()).toBeLessThan(6_000);
  });

  test("a server not shared profiles is refused at once, collected or not", async () => {
    boot(["models"]);
    const c = clock();
    expect(await profileGate("conv-w", "codex", "work", held, c)).toContain("profiles are not shared with server work");
    expect(c.sleeps).toEqual([]);
  });
});

describe("a saved Claude account", () => {
  test("a conversation of an extra server launches on none, whatever it is called and whatever is shared; the default's and an unpinned one are not gated", async () => {
    for (const share of [["models"], ["profiles"], ["profiles", "models", "capabilities", "settings", "resources"]]) {
      boot(share);
      expect(accountGate("conv-w")).toBe("it names a saved account of this machine, and saved accounts are not shared with server work");
      expect(accountGate("conv-l")).toContain("server lab");
      await expect(assertAccountShared("conv-w", "personal")).rejects.toBeInstanceOf(ProfileNotSharedError);
      await expect(assertAccountShared("conv-w", "no-such-account")).rejects.toThrow(/saved accounts are not shared with server work/);
      await expect(launchAccountOf("conv-w", "personal", undefined, { pinBy: "person" })).rejects.toBeInstanceOf(ProfileNotSharedError);
    }
    expect(accountGate("conv-d")).toBeNull();
    expect(accountGate("conv-unpinned")).toBeNull();
    await expect(assertAccountShared("conv-d", "personal")).resolves.toBeUndefined();
    await expect(assertAccountShared("conv-w", undefined)).resolves.toBeUndefined();
    await expect(assertAccountShared("conv-w", null)).resolves.toBeUndefined();
    await expect(assertAccountShared(undefined, "personal")).resolves.toBeUndefined();
    // No account named: the launch goes on to the machine's own login, as it did.
    await expect(launchAccountOf("conv-w", undefined)).resolves.toEqual({ prefix: expect.any(String) });
  });

  test("the pin the server holds is read before a backend is stopped: a switch for a conversation pinned to an extra server's account is refused with nothing stopped", async () => {
    boot(["profiles"]);
    const server = (cc_account: string | null) => ({ pinForResume: async () => ({ cc_account }) });
    expect(await accountProblem(server("personal"), "conv-w")).toContain("saved accounts are not shared with server work");
    expect(await accountProblem(server(null), "conv-w")).toBeUndefined();
    expect(await accountProblem(server("personal"), "conv-d")).toBeUndefined();
    expect(await accountProblem(undefined, "conv-w")).toBeUndefined();
  });
});

describe("every launch that resolves a saved Claude account goes through the gate", () => {
  test("the daemon names no account but through launchAccountOf, and a backend switch asks accountProblem before it stops anything", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "..", "daemon.ts"), "utf-8");
    expect(src).not.toMatch(/\blaunchAccountPrefix\(/);
    // The start, the tmux resume, the blank start and the Agent SDK host's shell prefix.
    expect(src.match(/\blaunchAccountOf\(/g)?.length).toBe(4);
    const switchAt = src.indexOf("async function switchConversationBackend");
    expect(src.indexOf("accountProblem(syncServiceRef, conversationId)", switchAt)).toBeGreaterThan(switchAt);
    expect(src.indexOf("accountProblem(syncServiceRef, conversationId)", switchAt)).toBeLessThan(src.indexOf("const outcome = await switchClaudeBackend", switchAt));
  });
});
