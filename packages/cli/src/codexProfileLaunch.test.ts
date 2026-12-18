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
  noteCodexProfileOfMessage,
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
    expect(launch).toEqual({ id: "work", model: "gpt-5.5-codex", home: profileDir("work"), homeKind: "profile" });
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
    const launch = await codexProfileLaunchFor(s, "c1");
    expect(launch?.home).toBe(machine.home);
    expect(launch?.homeKind).toBe("machine");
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

  test("a conversation with no memo entry and an unreadable server throws the retryable lookup error, never none", async () => {
    // Its first launch here can be a message or a fork import, which record nothing, so no entry does not mean no profile.
    const offline = server({ c9: "unreadable" });
    const err = await conversationCodexProfile(offline, "c9").catch((e) => e);
    expect(err).toBeInstanceOf(CodexProfileLookupError);
    expect(err).not.toBeInstanceOf(UndeliverableMessageError);
    await expect(resolveCodexProfile(offline, "c9")).rejects.toBeInstanceOf(CodexProfileLookupError);
    // No record of a thread at all is not a record that predates profiles: it still fails closed.
    await expect(resolveCodexProfile(offline, "c9", undefined, undefined, undefined)).rejects.toBeInstanceOf(CodexProfileLookupError);
  });

  test("a failed read gives none for a record that predates profiles, and never the machine's login when the memo knows a profile or there is no record", async () => {
    const offline = server({ pre: "unreadable", known: "unreadable", fresh: "unreadable" });
    // The record holds no profile (every record from before profiles): the read failing says nothing new.
    expect(await resolveCodexProfile(offline, "pre", undefined, undefined, null)).toBeNull();
    expect(await conversationCodexProfile(offline, "pre", undefined, null)).toBeNull();
    await expect(refuseCodexProfilePane(offline, "pre", null)).resolves.toBeUndefined();
    // A conversation this machine heard has a profile stays under it, whatever its record holds.
    await conversationCodexProfile(server({ known: { codex_profile: "work" } }), "known");
    expect(await resolveCodexProfile(offline, "known", undefined, undefined, null)).toMatchObject({ id: "work", home: profileDir("work") });
    await expect(refuseCodexProfilePane(offline, "known", null)).rejects.toBeInstanceOf(CodexProfilePaneError);
    // And with no record and nothing heard, it fails closed.
    await expect(resolveCodexProfile(offline, "fresh", undefined, undefined, undefined)).rejects.toBeInstanceOf(CodexProfileLookupError);
  });

  test("a record that holds no profile and a memo that says none answer together, without a read", async () => {
    let asked = 0;
    const counting = { getProjectInfo: async () => { asked++; return { codex_profile: null }; } };
    expect(await resolveCodexProfile(counting, "r1", undefined, undefined, null)).toBeNull(); // nothing heard yet: one read
    expect(asked).toBe(1);
    expect(await resolveCodexProfile(counting, "r1", undefined, undefined, null)).toBeNull();
    expect(asked).toBe(1);
    // A memo that names a profile is not none: the row is read (and wins).
    const named = { getProjectInfo: async () => ({ codex_profile: "work" }) };
    await conversationCodexProfile(named, "r2");
    expect(await resolveCodexProfile(named, "r2", undefined, undefined, null)).toMatchObject({ id: "work" });
  });

  test("a recorded none still reads the row: a profile it names wins, and a row that says none gives none", async () => {
    // The thread record says none (it started on the machine's login), the row now names a profile.
    const s = server({ c1: { codex_profile: "work" }, c2: { codex_profile: null } });
    expect(await conversationCodexProfile(s, "c1", undefined, null)).toEqual({ id: "work", model: undefined });
    expect((await resolveCodexProfile(s, "c1", undefined, undefined, null))?.home).toBe(profileDir("work"));
    expect(await conversationCodexProfile(s, "c2", undefined, null)).toBeNull();
    expect(await resolveCodexProfile(s, "c2", undefined, undefined, null)).toBeNull();
  });

  test("a memo file that cannot be parsed means unknown: it throws and is not written over", async () => {
    const online = server({ c1: { codex_profile: "work" } });
    await conversationCodexProfile(online, "c1");
    const memo = path.join(process.env.CODECAST_DIR!, "codex-profile-sessions.json");
    fs.writeFileSync(memo, '{"c1": {"id": "wor');
    const offline = server({ c1: "unreadable", c2: "unreadable" });
    await expect(conversationCodexProfile(offline, "c2")).rejects.toBeInstanceOf(CodexProfileLookupError);
    await expect(conversationCodexProfile(offline, "c1")).rejects.toBeInstanceOf(CodexProfileLookupError);
    // A new answer is not written over what is unknown.
    await conversationCodexProfile(server({ c3: { codex_profile: "home" } }), "c3");
    expect(fs.readFileSync(memo, "utf8")).toBe('{"c1": {"id": "wor');
  });

  test("a pane resume that carries the conversation's profile reads no conversation row", async () => {
    let asked = 0;
    const counting = { getProjectInfo: async () => { asked++; throw new Error("offline"); } };
    await expect(refuseCodexProfilePane(counting, "c1", undefined, { id: "work" })).rejects.toBeInstanceOf(CodexProfilePaneError);
    await expect(refuseCodexProfilePane(counting, "c1", undefined, null)).resolves.toBeUndefined();
    expect(asked).toBe(0);
    // A command that does not say asks the conversation, as before.
    await expect(refuseCodexProfilePane(counting, "c1", undefined, undefined)).rejects.toBeInstanceOf(CodexProfileLookupError);
    expect(asked).toBe(1);
  });

  test("a thread this machine has a record of answers from that record, without asking the server", async () => {
    let asked = 0;
    const counting = { getProjectInfo: async () => { asked++; throw new Error("offline"); } };
    expect(await conversationCodexProfile(counting, "c1", undefined, { id: "work" })).toEqual({ id: "work" });
    expect(await resolveCodexProfile(counting, "c1", undefined, undefined, { id: "work" })).toMatchObject({ id: "work", home: profileDir("work") });
    await expect(refuseCodexProfilePane(counting, "c1", { id: "work" })).rejects.toBeInstanceOf(CodexProfilePaneError);
    expect(asked).toBe(0);
    // A recorded none is not an answer by itself: it asks, and an unreadable server falls back to the record's none.
    expect(await conversationCodexProfile(counting, "c1", undefined, null)).toBeNull();
    expect(asked).toBe(1);
  });

  test("the memo keeps the newest 500 answers, and drops a profile answer nothing confirmed for 90 days", async () => {
    const memo = path.join(process.env.CODECAST_DIR!, "codex-profile-sessions.json");
    const day = 24 * 60 * 60 * 1000;
    const recentAt = Date.now() - 80 * day;
    const full: Record<string, unknown> = {
      stale: { id: "work", at: Date.now() - 100 * day },
      recent: { id: "work", model: "gpt-5.5-codex", at: recentAt },
      legacy: { id: "work" }, // written before answers were stamped
    };
    for (let i = 0; i < 497; i++) full[`none-${i}`] = null;
    fs.writeFileSync(memo, JSON.stringify(full));
    await codexProfileLaunchFor(server({}), "newest", null);
    const entries = JSON.parse(fs.readFileSync(memo, "utf8"));
    expect(entries.stale).toBeUndefined(); // aged out
    expect(entries.recent).toEqual({ id: "work", model: "gpt-5.5-codex", at: recentAt }); // used within 90 days: kept as it was
    expect(entries.legacy).toEqual({ id: "work", at: expect.any(Number) }); // counts from now
    expect(Object.keys(entries)).toHaveLength(500);
    expect(entries["none-0"]).toBeNull();
    // Past the cap the oldest go first, profile answers too.
    await codexProfileLaunchFor(server({}), "newer", null);
    await codexProfileLaunchFor(server({}), "newest-2", null);
    const trimmed = JSON.parse(fs.readFileSync(memo, "utf8"));
    expect(Object.keys(trimmed)).toHaveLength(500);
    expect(trimmed.recent).toBeUndefined();
    expect(trimmed["newest-2"]).toBeNull();
  });

  test("a profile answer used lately is kept and stamped again, and the answer itself comes back without its stamp", async () => {
    const memo = path.join(process.env.CODECAST_DIR!, "codex-profile-sessions.json");
    const day = 24 * 60 * 60 * 1000;
    fs.writeFileSync(memo, JSON.stringify({ c1: { id: "work", model: "gpt-5.5-codex", at: Date.now() - 89 * day } }));
    await conversationCodexProfile(server({ c1: { codex_profile: "work", codex_profile_model: "gpt-5.5-codex" } }), "c1");
    expect(Date.now() - JSON.parse(fs.readFileSync(memo, "utf8")).c1.at).toBeLessThan(60_000);
    expect(await conversationCodexProfile(server({ c1: "unreadable" }), "c1")).toEqual({ id: "work", model: "gpt-5.5-codex" });
    // Confirmed again at once: nothing is written.
    const written = fs.statSync(memo).ino;
    await conversationCodexProfile(server({ c1: { codex_profile: "work", codex_profile_model: "gpt-5.5-codex" } }), "c1");
    expect(fs.statSync(memo).ino).toBe(written);
  });
});

describe("a profile a pending message carries", () => {
  /** A server that counts how often its row is read and fails when it is. */
  function counting() {
    const reads = { count: 0 };
    return { reads, getProjectInfo: async () => { reads.count++; throw new Error("offline"); } };
  }

  test("a delivery to a session with no profile makes no read of the row", async () => {
    const s = counting();
    noteCodexProfileOfMessage("pane-1", { conversation_codex_profile: null, conversation_codex_profile_model: null });
    expect(await resolveCodexProfile(s, "pane-1")).toBeNull();
    await expect(refuseCodexProfilePane(s, "pane-1")).resolves.toBeUndefined();
    expect(await resolveCodexProfile(s, "pane-1", undefined, undefined, null)).toBeNull();
    expect(s.reads.count).toBe(0);
  });

  test("the profile it names is found on this machine and its model passes through", async () => {
    const s = counting();
    noteCodexProfileOfMessage("pane-2", { conversation_codex_profile: "work", conversation_codex_profile_model: "gpt-5.5-codex" });
    expect(await resolveCodexProfile(s, "pane-2")).toEqual({ id: "work", model: "gpt-5.5-codex", home: profileDir("work"), homeKind: "profile" });
    await expect(refuseCodexProfilePane(s, "pane-2")).rejects.toBeInstanceOf(CodexProfilePaneError);
    // A profile this machine lacks is still refused, never run on the machine's login.
    noteCodexProfileOfMessage("pane-3", { conversation_codex_profile: "gone" });
    await expect(resolveCodexProfile(s, "pane-3")).rejects.toBeInstanceOf(CodexProfileUnavailableError);
    expect(s.reads.count).toBe(0);
  });

  test("a profile this machine's record holds answers first, and the row it carried is heard when the record holds none", async () => {
    const s = counting();
    noteCodexProfileOfMessage("pane-4", { conversation_codex_profile: null });
    expect(await resolveCodexProfile(s, "pane-4", undefined, undefined, { id: "work" })).toMatchObject({ id: "work" });
    noteCodexProfileOfMessage("pane-5", { conversation_codex_profile: "work" });
    expect(await resolveCodexProfile(s, "pane-5", undefined, undefined, null)).toMatchObject({ id: "work" });
    expect(s.reads.count).toBe(0);
  });

  test("a message from a server that does not carry it, or carries nonsense, still reads the row", async () => {
    const s = counting();
    noteCodexProfileOfMessage("pane-6", {});
    noteCodexProfileOfMessage("pane-7", { conversation_codex_profile: 7 });
    await expect(resolveCodexProfile(s, "pane-6")).rejects.toBeInstanceOf(CodexProfileLookupError);
    await expect(resolveCodexProfile(s, "pane-7")).rejects.toBeInstanceOf(CodexProfileLookupError);
    expect(s.reads.count).toBe(2);
  });

  test("it answers only while recent: a conversation asked about much later is read again", async () => {
    const s = counting();
    noteCodexProfileOfMessage("pane-8", { conversation_codex_profile: null }, Date.now() - 6 * 60_000);
    await expect(resolveCodexProfile(s, "pane-8")).rejects.toBeInstanceOf(CodexProfileLookupError);
    expect(s.reads.count).toBe(1);
  });

  test("it is the server's word, so it is remembered for a later read that fails", async () => {
    noteCodexProfileOfMessage("pane-9", { conversation_codex_profile: "work" });
    await resolveCodexProfile(counting(), "pane-9");
    expect(await conversationCodexProfile(server({ "pane-9": "unreadable" }), "pane-9")).toEqual({ id: "work" });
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
