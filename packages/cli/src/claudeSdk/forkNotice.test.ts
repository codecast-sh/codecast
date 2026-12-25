// What a fork says on its session, and the pin lookup a host start falls back on.

import { beforeEach, describe, expect, test } from "bun:test";
import { forkNoticeUuid } from "@codecast/shared/contracts/sessionNotice";
import { afterForkResume, noteForkAccount, noteForkFallback, resetForkNotices, sayBackendFallback, sayForkNotices } from "./forkNotice.js";
import { pinOrRow } from "./forkHost.js";

const command = (conversation: string, over: Record<string, unknown> = {}) => ({
  command: "fork_session",
  args: JSON.stringify({ conversation_id: conversation, fork: true, ...over }),
});

function deps(pin: { cc_account: string | null; cc_account_auto?: boolean } | null, problem: string | null = null) {
  const written: Array<[string, string | undefined]> = [];
  const rows: Array<{ conversationId: string; message: Record<string, unknown> }> = [];
  return {
    written,
    rows,
    d: {
      server: {
        pinForResume: async () => pin,
        addMessages: async (p: { conversationId: string; messages: Array<Record<string, unknown>> }) => {
          for (const message of p.messages) { rows.push({ conversationId: p.conversationId, message }); written.push([p.conversationId, message.content as string]); }
          return { inserted: 1, ids: [] };
        },
      } as never,
      problem: () => problem,
      log: () => {},
    },
  };
}

beforeEach(() => resetForkNotices());

describe("a fork says on its session what it could not keep", () => {
  test("a pin this machine cannot launch is named, to the owner, once, as a line in the conversation and no error", async () => {
    noteForkAccount(command("c1", { fork_account: "kept" }));
    const { written, rows, d } = deps({ cc_account: "work" }, 'no saved account named "work" on this machine');
    expect(await sayForkNotices(true, "c1", d)).toBe(true);
    expect(rows[0]).toMatchObject({ conversationId: "c1", message: { messageUuid: forkNoticeUuid("c1"), role: "system", subtype: "informational" } });
    expect((d.server as Record<string, unknown>).setSessionError).toBeUndefined();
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

  test("an account that was not carried is named, and only what is known is said", async () => {
    noteForkAccount(command("c4", { fork_account: "elsewhere", fork_account_name: "work" }));
    const { written, d } = deps(null, 'no saved account named "work" on this machine');
    await sayForkNotices(true, "c4", d);
    expect(written).toEqual([["c4", `The original session is pinned to the Claude account "work". This fork runs on this machine's default account.`]]);
  });

  test("an account this machine has under that name is said so, and still pins nothing", async () => {
    noteForkAccount(command("c4b", { fork_account: "elsewhere", fork_account_name: "work" }));
    const { written, d } = deps(null, null);
    await sayForkNotices(true, "c4b", d);
    expect(written).toEqual([["c4b", `The original session is pinned to the Claude account "work", which this machine has under that name. This fork runs on this machine's default account.`]]);
    expect(written[0]![1]).toContain("default account");
  });

  test("a command that names no account still says what is true", async () => {
    noteForkAccount(command("c4c", { fork_account: "elsewhere" }));
    const { written, d } = deps(null);
    await sayForkNotices(true, "c4c", d);
    expect(written).toEqual([["c4c", "The original session is pinned to a Claude account. This fork runs on this machine's default account."]]);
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
    noteForkAccount(command("c7", { fork_account: "elsewhere", fork_account_name: "work" }));
    const { written, d } = deps(null);
    await sayForkNotices(false, "c7", d);
    expect(written).toEqual([]);
    await sayForkNotices(true, "c7", d);
    expect(written).toHaveLength(1);
  });

  test("a note nobody used does not outlive ten minutes", async () => {
    const at = Date.now();
    noteForkAccount(command("c8", { fork_account: "elsewhere", fork_account_name: "work" }), at);
    const { written, d } = deps(null);
    await sayForkNotices(true, "c8", d, at + 11 * 60_000);
    expect(written).toEqual([]);
  });

  test("the reason a host did not start joins it, and a host that starts takes it back", async () => {
    noteForkFallback("c9", "host did not start");
    const a = deps(null);
    await sayForkNotices(true, "c9", a.d);
    expect(a.written).toEqual([["c9", "Could not start the direct connection, so this session runs in the terminal: host did not start"]]);
    expect(a.rows[0]!.message).toMatchObject({ messageUuid: forkNoticeUuid("c9"), role: "system", subtype: "informational" });
    noteForkFallback("c10", "host did not start");
    noteForkFallback("c10", undefined);
    const b = deps(null);
    await sayForkNotices(true, "c10", b.d);
    expect(b.written).toEqual([]);
  });
});

describe("a manual switch that fell back to the terminal says so as a line, once per switch", () => {
  test("a system row under the switch's own uuid, and no error on the session", async () => {
    const { rows, d } = deps(null);
    await sayBackendFallback(d.server, "c11", "no direct host", () => {}, 7);
    await sayBackendFallback(d.server, "c11", "no direct host", () => {}, 7);
    expect(rows.map((r) => r.message.messageUuid)).toEqual(["codecast-notice:switch:c11:7", "codecast-notice:switch:c11:7"]);
    expect(rows[0]!.message).toMatchObject({ role: "system", subtype: "informational", content: "Could not start the direct connection, so this session runs in the terminal: no direct host" });
    expect((d.server as Record<string, unknown>).setSessionError).toBeUndefined();
  });

  test("a notice that cannot be written is logged and breaks nothing", async () => {
    const lines: string[] = [];
    await sayBackendFallback({ addMessages: async () => { throw new Error("offline"); } } as never, "c12", "x", (l) => lines.push(l));
    expect(lines).toEqual(["[fork-notice] could not write the notice: offline"]);
  });
});

describe("a resume a kill ended is not repaired", () => {
  const end = (conversation: string, killed: boolean) => {
    let ended = 0;
    return afterForkResume(false, conversation, { ...deps(null).d, killed: () => killed, ended: () => { ended++; } }).then(() => ended);
  };

  test("a fork's resume a kill ended counts as cancelled", async () => {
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
