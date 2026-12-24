// What a fork says on its session, and the pin lookup a host start falls back on.

import { beforeEach, describe, expect, test } from "bun:test";
import { afterForkResume, noteForkAccount, noteForkFallback, resetForkNotices, sayForkNotices } from "./forkNotice.js";
import { pinOrRow } from "./forkHost.js";

const command = (conversation: string, over: Record<string, unknown> = {}) => ({
  command: "fork_session",
  args: JSON.stringify({ conversation_id: conversation, fork: true, ...over }),
});

function deps(pin: { cc_account: string | null; cc_account_auto?: boolean } | null, problem: string | null = null) {
  const written: Array<[string, string | undefined]> = [];
  return {
    written,
    d: {
      server: { pinForResume: async () => pin, setSessionError: async (c: string, e?: string) => { written.push([c, e]); } } as never,
      problem: () => problem,
      log: () => {},
    },
  };
}

beforeEach(() => resetForkNotices());

describe("a fork says on its session what it could not keep", () => {
  test("a pin this machine cannot launch is named, to the owner, once", async () => {
    noteForkAccount(command("c1", { fork_account: "kept" }));
    const { written, d } = deps({ cc_account: "work" }, 'no saved account named "work" on this machine');
    expect(await sayForkNotices(true, "c1", d)).toBe(true);
    expect(written).toEqual([["c1", `This fork runs on this machine's default Claude account: no saved account named "work" on this machine`]]);
    noteForkAccount(command("c1", { fork_account: "kept" }));
    await sayForkNotices(true, "c1", d);
    expect(written).toHaveLength(1);
  });

  test("a pin that launches, or one the machine chose, needs no word", async () => {
    noteForkAccount(command("c2", { fork_account: "kept" }));
    const ok = deps({ cc_account: "work" }, null);
    await sayForkNotices(true, "c2", ok.d);
    noteForkAccount(command("c3", { fork_account: "kept" }));
    const auto = deps({ cc_account: "work", cc_account_auto: true }, "signed out");
    await sayForkNotices(true, "c3", auto.d);
    expect([ok.written, auto.written]).toEqual([[], []]);
  });

  test("an account that could not travel is said without a name", async () => {
    noteForkAccount(command("c4", { fork_account: "elsewhere" }));
    const { written, d } = deps(null);
    await sayForkNotices(true, "c4", d);
    expect(written).toHaveLength(1);
    expect(written[0]![1]).toContain("not on this machine");
    expect(written[0]![1]).not.toContain('"');
  });

  test("a command with no word about an account, or not a fork, says nothing", async () => {
    noteForkAccount(command("c5"));
    noteForkAccount(command("c6", { fork: false, fork_account: "elsewhere" }));
    const { written, d } = deps({ cc_account: "work" }, "gone");
    await sayForkNotices(true, "c5", d);
    await sayForkNotices(true, "c6", d);
    expect(written).toEqual([]);
  });

  test("a resume that did not run keeps the note for the one that does", async () => {
    noteForkAccount(command("c7", { fork_account: "elsewhere" }));
    const { written, d } = deps(null);
    await sayForkNotices(false, "c7", d);
    expect(written).toEqual([]);
    await sayForkNotices(true, "c7", d);
    expect(written).toHaveLength(1);
  });

  test("a note nobody used does not outlive ten minutes", async () => {
    const at = Date.now();
    noteForkAccount(command("c8", { fork_account: "elsewhere" }), at);
    const { written, d } = deps(null);
    await sayForkNotices(true, "c8", d, at + 11 * 60_000);
    expect(written).toEqual([]);
  });

  test("the reason a host did not start joins it, and a host that starts takes it back", async () => {
    noteForkFallback("c9", "host did not start");
    const a = deps(null);
    await sayForkNotices(true, "c9", a.d);
    expect(a.written).toEqual([["c9", "Could not start the direct connection, so this session runs in the terminal: host did not start"]]);
    noteForkFallback("c10", "host did not start");
    noteForkFallback("c10", undefined);
    const b = deps(null);
    await sayForkNotices(true, "c10", b.d);
    expect(b.written).toEqual([]);
  });
});

describe("a resume a kill ended is not repaired", () => {
  const end = (conversation: string, taken: boolean) => {
    let ended = 0;
    return afterForkResume(false, conversation, { ...deps(null).d, taken: () => taken, ended: () => { ended++; } }).then(() => ended);
  };

  test("a fork's resume taken out of tracking counts as cancelled", async () => {
    noteForkAccount(command("k1"));
    expect(await end("k1", true)).toBe(1);
    expect(await end("k1", false)).toBe(0);
  });

  test("a resume of a conversation that is no fork is left as it was", async () => {
    expect(await end("never-forked", true)).toBe(0);
  });
});

describe("the pin a host start runs on", () => {
  const server = (pin: { cc_account: string | null; cc_account_auto?: boolean } | null, row: { cc_account: string | null; cc_account_auto?: boolean } | null | "throws") => ({
    pinForResume: async () => pin,
    getProjectInfo: async () => { if (row === "throws") throw new Error("offline"); return row; },
  });

  test("the server's answer wins", async () => {
    expect(await pinOrRow(server({ cc_account: "work" }, { cc_account: "home" }), "c")).toEqual({ cc_account: "work" });
  });

  test("without an answer the conversation's row, as the tmux resume reads it", async () => {
    expect(await pinOrRow(server(null, { cc_account: "home", cc_account_auto: true }), "c")).toEqual({ cc_account: "home", cc_account_auto: true });
  });

  test("with neither, no pin", async () => {
    expect(await pinOrRow(server(null, "throws"), "c")).toBeNull();
    expect(await pinOrRow(undefined, "c")).toBeNull();
  });
});
