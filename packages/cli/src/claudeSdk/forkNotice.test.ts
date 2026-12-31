// What a fork says on its session, and the pin lookup a host start falls back on.

import { beforeEach, describe, expect, test } from "bun:test";
import { forkNoticeUuid } from "@codecast/shared/contracts/sessionNotice";
import { ELSEWHERE_NOTICE, FALLBACK_NOTICE, KEPT_NOTICE, noteForkAccount, noteForkFallback, resetForkNotices, sayBackendFallback, sayForkNotices } from "./forkNotice.js";

const command = (conversation: string, over: Record<string, unknown> = {}) => ({
  command: "fork_session",
  args: JSON.stringify({ conversation_id: conversation, fork: true, ...over }),
});

let logged: string[] = [];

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
      log: (line: string) => { logged.push(line); },
    },
  };
}

beforeEach(() => { resetForkNotices(); logged = []; });

describe("a fork says on its session what it could not keep", () => {
  test("a pin this machine cannot launch is named, to the owner, once, as a line in the conversation and no error", async () => {
    noteForkAccount(command("c1", { fork_account: "kept" }));
    const { written, rows, d } = deps({ cc_account: "work" }, 'no saved account named "work" on this machine');
    expect(await sayForkNotices(true, "c1", d)).toBe(true);
    expect(rows[0]).toMatchObject({ conversationId: "c1", message: { messageUuid: forkNoticeUuid("c1"), role: "system", subtype: "informational" } });
    expect((d.server as Record<string, unknown>).setSessionError).toBeUndefined();
    expect(written).toEqual([["c1", KEPT_NOTICE]]);
    // The detail is for this machine's log, never for the conversation's readers.
    expect(logged.join("\n")).toContain('no saved account named "work" on this machine');
    expect(written[0]![1]).not.toContain("work");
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

  test("an account that was not carried is said without a name, and still pins nothing", async () => {
    noteForkAccount(command("c4", { fork_account: "elsewhere" }));
    const { written, d } = deps(null, 'no saved account named "work" on this machine (saved: home, pool-ada.admin)');
    await sayForkNotices(true, "c4", d);
    expect(written).toEqual([["c4", ELSEWHERE_NOTICE]]);
  });

  test("a command from an older server that still carries a name does not put it on the session", async () => {
    noteForkAccount(command("c4b", { fork_account: "elsewhere", fork_account_name: "mia.cole" }));
    const { written, d } = deps(null, null);
    await sayForkNotices(true, "c4b", d);
    expect(written).toEqual([["c4b", ELSEWHERE_NOTICE]]);
    expect(JSON.stringify(written)).not.toContain("mia.cole");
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
    noteForkFallback("c9", "host did not start at /home/mia/bin/claude");
    const a = deps(null);
    await sayForkNotices(true, "c9", a.d);
    expect(a.written).toEqual([["c9", FALLBACK_NOTICE]]);
    expect(logged.join("\n")).toContain("host did not start at /home/mia/bin/claude");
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
    await sayBackendFallback(d.server, "c11", "no direct host for mia.cole", () => {}, 7);
    await sayBackendFallback(d.server, "c11", "no direct host for mia.cole", () => {}, 7);
    expect(rows.map((r) => r.message.messageUuid)).toEqual(["codecast-notice:switch:c11:7", "codecast-notice:switch:c11:7"]);
    expect(rows[0]!.message).toMatchObject({ role: "system", subtype: "informational", content: FALLBACK_NOTICE });
    expect((d.server as Record<string, unknown>).setSessionError).toBeUndefined();
  });

  test("a notice that cannot be written is logged and breaks nothing", async () => {
    const lines: string[] = [];
    await sayBackendFallback({ addMessages: async () => { throw new Error("offline"); } } as never, "c12", "x", (l) => lines.push(l));
    expect(lines.at(-1)).toBe("[fork-notice] could not write the notice: offline");
  });
});
