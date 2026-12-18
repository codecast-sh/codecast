import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { profileDir } from "./codexAccounts.js";
import {
  CodexProfileLookupError,
  CodexProfilePaneError,
  CodexProfileUnavailableError,
  carriedCodexProfile,
  codexProfileLaunchFor,
  codexProfileProblem,
  codexProfileRefused,
  conversationCodexProfile,
  refuseCodexProfilePane,
  requestedCodexProfile,
  resolveCodexProfile,
  type CodexProfileRow,
} from "./codexProfileLaunch.js";
import { UndeliverableMessageError } from "./terminalHold.js";
import { codexMachine, type CodexMachine } from "./test-helpers/codexProfileHomes.js";

let machine: CodexMachine;

beforeEach(() => {
  machine = codexMachine();
  machine.saveProfile("work", "work@example.test", "acct-work", 'model = "gpt-5.5-codex"\n');
  machine.saveProfile("home", "home@example.test", "acct-home");
});
afterEach(() => machine.restore());

/** A server whose row for each conversation is what the test says, as SyncService answers. */
function server(rows: Record<string, CodexProfileRow | null | "unreadable"> = {}) {
  const errors: [string, string | undefined][] = [];
  return {
    errors,
    getProjectInfo: async (id: string) => {
      const row = rows[id];
      if (row === "unreadable") throw new Error("offline");
      return row ?? null;
    },
    setSessionError: async (id: string, error?: string) => { errors.push([id, error]); },
  };
}

describe("running a conversation under a Codex profile", () => {
  test("a conversation with no profile runs as it always did", async () => {
    const s = server({ c1: { codex_profile: null } });
    expect(await conversationCodexProfile(s, "c1")).toBeNull();
    expect(await resolveCodexProfile(s, "c1")).toBeNull();
    expect(await codexProfileLaunchFor(s, "c1")).toBeNull();
    expect(await codexProfileLaunchFor(s, undefined)).toBeNull();
  });

  test("the server row names the profile and this machine's disk names its home", async () => {
    const s = server({ c1: { codex_profile: "work", codex_profile_model: "gpt-5.5-codex" } });
    const launch = await codexProfileLaunchFor(s, "c1");
    expect(launch).toEqual({ id: "work", model: "gpt-5.5-codex", home: profileDir("work") });
  });

  test("a start that names a profile launches it and a resume reads it back from the row", async () => {
    const s = server({ c1: { codex_profile: "work" } });
    expect((await codexProfileLaunchFor(s, "c1", requestedCodexProfile({ codex_profile: "work", model: "gpt-5.5-codex" })))?.home).toBe(profileDir("work"));
    // The profile survives a resume: nothing carried, the row says it.
    expect((await codexProfileLaunchFor(s, "c1"))?.id).toBe("work");
  });

  test("a model that is not a plain id never reaches a launch", async () => {
    const url = ["https:", "", "gateway.invalid", "v1"].join("/");
    const s = server({ c1: { codex_profile: "work", codex_profile_model: url } });
    expect((await codexProfileLaunchFor(s, "c1"))?.model).toBeUndefined();
  });

  test("the machine's signed-in account runs in the machine's own home", async () => {
    const s = server({ c1: { codex_profile: "home" } });
    expect((await codexProfileLaunchFor(s, "c1"))?.home).toBe(machine.home);
  });
});

describe("a profile the machine no longer has", () => {
  async function gone() {
    fs.rmSync(profileDir("work"), { recursive: true, force: true });
    const index = path.join(process.env.CODECAST_DIR!, "codex-accounts.json");
    const parsed = JSON.parse(fs.readFileSync(index, "utf8"));
    delete parsed.profiles.work;
    fs.writeFileSync(index, JSON.stringify(parsed));
  }

  test("fails clearly, says so on the session and never falls back to the machine's login", async () => {
    const s = server({ c1: { codex_profile: "work" } });
    await gone();
    const err = await codexProfileLaunchFor(s, "c1").catch((e) => e);
    expect(err).toBeInstanceOf(CodexProfileUnavailableError);
    expect(err).toBeInstanceOf(UndeliverableMessageError);
    expect(err.message).toBe('Codex profile "work" is not on this machine. Restore it, or start a new session.');
    expect(s.errors).toEqual([["c1", err.message]]);
    // Still refused on the next launch: the missing profile is not forgotten as "none".
    await expect(codexProfileLaunchFor(s, "c1")).rejects.toBeInstanceOf(CodexProfileUnavailableError);
  });

  test("a start that carried the profile and found it gone is not remembered as unprofiled", async () => {
    const s = server({});
    await gone();
    await expect(codexProfileLaunchFor(s, "c1", requestedCodexProfile({ codex_profile: "work" }))).rejects.toBeInstanceOf(CodexProfileUnavailableError);
    // A message to the conversation with the server row unreadable still refuses.
    const offline = server({ c1: "unreadable" });
    await expect(resolveCodexProfile(offline, "c1")).rejects.toBeInstanceOf(CodexProfileUnavailableError);
  });

  test("the error names the id and nothing of the machine", async () => {
    const s = server({ c1: { codex_profile: "work" } });
    await gone();
    const err = await codexProfileLaunchFor(s, "c1").catch((e) => e);
    expect(err.message).not.toContain(machine.root);
  });

  test("a preflight reports the reason and a resume's catch makes it a failed resume", async () => {
    const s = server({ c1: { codex_profile: "work" } });
    await gone();
    expect(await codexProfileProblem(s, "c1")).toContain('"work"');
    const logged: string[] = [];
    const err = await codexProfileLaunchFor(s, "c1").catch((e) => e);
    expect(codexProfileRefused(err, (line) => logged.push(line), () => { throw new Error("not reached"); })).toBe(false);
    expect(logged[0]).toContain("Not resuming");
    expect(() => codexProfileRefused(new Error("boom"), () => {}, (e) => { throw e; })).toThrow("boom");
  });
});

describe("a server that cannot be read", () => {
  test("with a record of the conversation it uses that, and a profile never turns into none", async () => {
    const online = server({ c1: { codex_profile: "work", codex_profile_model: "gpt-5.5-codex" }, c2: { codex_profile: null } });
    await conversationCodexProfile(online, "c1");
    await conversationCodexProfile(online, "c2");
    const offline = server({ c1: "unreadable", c2: "unreadable" });
    expect(await conversationCodexProfile(offline, "c1")).toEqual({ id: "work", model: "gpt-5.5-codex" });
    expect(await conversationCodexProfile(offline, "c2")).toBeNull();
  });

  test("with no record at all it refuses to guess", async () => {
    const offline = server({ c9: "unreadable" });
    await expect(conversationCodexProfile(offline, "c9")).rejects.toBeInstanceOf(CodexProfileLookupError);
  });
});

describe("what a command carries", () => {
  test("a start names its profile and model, or none", () => {
    expect(requestedCodexProfile({})).toBeNull();
    expect(requestedCodexProfile({ codex_profile: "work", model: "gpt-5.5-codex" })).toEqual({ id: "work", model: "gpt-5.5-codex" });
  });

  test("a resume carries the profile, an explicit none, or nothing", async () => {
    expect(carriedCodexProfile({})).toBeUndefined();
    expect(carriedCodexProfile({ codex_profile: null })).toBeNull();
    expect(carriedCodexProfile({ codex_profile: "work", codex_profile_model: "m-1" })).toEqual({ id: "work", model: "m-1" });
    // The server's answer wins over what an earlier launch remembered.
    const s = server({ c1: { codex_profile: "work" } });
    await codexProfileLaunchFor(s, "c1");
    expect(await codexProfileProblem(s, "c1", null)).toBeUndefined();
    expect(await resolveCodexProfile(server({ c1: "unreadable" }), "c1", carriedCodexProfile({ codex_profile: null }))).toBeNull();
  });
});

describe("a terminal pane", () => {
  test("is refused for a profile conversation and allowed for one with none", async () => {
    const s = server({ c1: { codex_profile: "work" }, c2: { codex_profile: null } });
    await expect(refuseCodexProfilePane(s, "c1")).rejects.toBeInstanceOf(CodexProfilePaneError);
    await expect(refuseCodexProfilePane(s, "c1")).rejects.toMatchObject({ message: expect.stringContaining('"work"') });
    await expect(refuseCodexProfilePane(s, "c2")).resolves.toBeUndefined();
    await expect(refuseCodexProfilePane(s, undefined)).resolves.toBeUndefined();
  });
});
