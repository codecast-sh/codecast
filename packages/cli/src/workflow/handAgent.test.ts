import { describe, expect, test } from "bun:test";
import { buildAccountUsage, type AccountUsageRow, type UsageProfile } from "../usageCommand.js";
import { buildCodexUsageRows } from "../codexUsageRows.js";
import { agentWithRoom, hasRoom } from "./handAgent.js";

const NOW = Date.now();
const DAY = 86_400_000;
const usage = (percent: number) => ({ weekly: { percent, resets_at: NOW + 6 * DAY }, fetched_at: NOW - 60_000 });
const claude = (...accounts: Array<{ percent: number; active?: boolean }>): AccountUsageRow[] =>
  buildAccountUsage(accounts.map((a, i) => ({ name: `acct-${i}`, email: `a${i}@example.com`, active: !!a.active, usage: usage(a.percent) })) as UsageProfile[], NOW);
const codex = (percent: number | null): AccountUsageRow[] =>
  buildCodexUsageRows([{ name: "(active login)", email: "c@example.com", active: true, loginUsable: true, ...(percent === null ? {} : { usage: usage(percent) }) }], NOW);
const start = (named: string, rows: AccountUsageRow[]) => agentWithRoom(named, async () => rows);

describe("the agent a run's hand starts as", () => {
  test("Codex known to be spent, Claude with room: it starts as Claude", async () => {
    expect(await start("codex", [...claude({ percent: 74, active: true }), ...codex(100)])).toBe("claude_code");
  });

  test("the Claude login in use is spent, and one it can be switched to has room", async () => {
    expect(await start("codex", [...claude({ percent: 100, active: true }, { percent: 24 }), ...codex(100)])).toBe("claude_code");
  });

  test("Claude spent on every account, Codex with room: it starts as Codex", async () => {
    expect(await start("claude_code", [...claude({ percent: 100, active: true }, { percent: 100 }), ...codex(30)])).toBe("codex");
  });

  test("the named agent has room, both are spent, or no reading says: the named one starts", async () => {
    expect(await start("codex", [...claude({ percent: 10, active: true }), ...codex(99)])).toBe("codex");
    expect(await start("codex", [...claude({ percent: 100, active: true }), ...codex(100)])).toBe("codex");
    expect(await start("codex", [...claude({ percent: 10, active: true }), ...codex(null)])).toBe("codex");
    expect(await start("codex", codex(100))).toBe("codex");
    expect(await agentWithRoom("codex", async () => { throw new Error("unreadable"); })).toBe("codex");
  });

  test("another agent is started as named, and nothing is read for it", async () => {
    expect(await agentWithRoom("grok", async () => { throw new Error("read"); })).toBe("grok");
  });

  test("a machine with no login for an agent is not known to have room", () => {
    expect(hasRoom("claude_code", codex(10))).toBeNull();
  });
});
