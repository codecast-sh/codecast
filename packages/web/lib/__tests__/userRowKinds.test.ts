import { describe, expect, test } from "bun:test";
import { formatDecisionAnswer, formatVaultReady } from "@codecast/shared/contracts";
import { classifyUserRows, pairCommandExpansions } from "../userRowKinds";

let ts = 1;
const row = (role: string, content: string, extra: Record<string, unknown> = {}) => ({ _id: `m${ts}`, role, content, timestamp: ts++, ...extra });
const kindsOf = (msgs: any[]) => {
  const timeline = msgs.map((m) => ({ type: "message" as const, data: m, timestamp: m.timestamp }));
  const kinds = classifyUserRows(timeline, msgs, { agentType: "claude_code" });
  return { kinds, expansions: pairCommandExpansions(timeline, kinds) };
};

describe("user row kinds", () => {
  test("a slash command takes the prompt it expanded to", () => {
    const msgs = [
      row("assistant", "Ready."),
      row("user", "<command-message>deploy</command-message>\n<command-name>/deploy</command-name>\n<command-args>web</command-args>"),
      row("user", "Base directory for this skill: /skills/deploy\n\n# Deploy"),
    ];
    const { kinds, expansions } = kindsOf(msgs);
    expect(kinds.get(msgs[1]._id)?.kind).toBe("command");
    expect(expansions.byCommand.get(msgs[1]._id)).toContain("# Deploy");
    expect(expansions.consumed.has(msgs[2]._id)).toBe(true);
  });

  test("`!` bash input pairs with its output", () => {
    const msgs = [row("assistant", "Ready."), row("user", "<bash-input>ls</bash-input>"), row("user", "<bash-stdout>a\nb</bash-stdout><bash-stderr></bash-stderr>")];
    const { kinds, expansions } = kindsOf(msgs);
    expect(kinds.get(msgs[1]._id)).toEqual({ kind: "bash_input", command: "ls" });
    expect(expansions.bashByInput.get(msgs[1]._id)).toEqual({ stdout: "a\nb", stderr: "" });
    expect(expansions.consumed.has(msgs[2]._id)).toBe(true);
  });

  test("a row after an ask is the poll's answer, whatever it says", () => {
    const msgs = [
      row("assistant", "", { tool_calls: [{ id: "t1", name: "AskUserQuestion", input: "{}" }] }),
      row("user", "<command-name>/deploy</command-name>"),
    ];
    expect(kindsOf(msgs).kinds.get(msgs[1]._id)?.kind).toBe("poll_response");
  });

  // A hosted retry fold counts only normal and direct_user rows as a person's turn.
  test("a vault-ready line and a decision answer are not typed by a person", () => {
    const msgs = [
      row("assistant", "Need a key."),
      row("user", formatVaultReady({ short_id: "sec-1", name: "zz-stripe", kind: "key", vars: ["STRIPE_KEY"] })),
      row("user", formatDecisionAnswer({ id: "ds-1", question: "Ship?", answer: "Yes" })),
      row("user", "go on"),
    ];
    const { kinds } = kindsOf(msgs);
    expect(msgs.slice(1).map((m) => kinds.get(m._id)?.kind)).toEqual(["vault_ready", "decision_answer", "normal"]);
  });
});

// ct-112091: a push classifies the rows it touched, not every user row again,
// and a row whose neighbour changed is classified afresh.
describe("classifyUserRows across pushes", () => {
  test("unchanged rows keep their kind object; a row after a changed neighbour is redone", () => {
    const msgs = [row("user", "first prompt"), row("assistant", "Working."), row("user", "second prompt"), row("assistant", "Done.")];
    const { kinds } = kindsOf(msgs);
    const grown = [...msgs, row("assistant", "More.")];
    const again = kindsOf(grown).kinds;
    expect(again.get(msgs[0]._id)).toBe(kinds.get(msgs[0]._id)!);
    expect(again.get(msgs[2]._id)).toBe(kinds.get(msgs[2]._id)!);
    const replaced = [msgs[0], { ...msgs[1], content: "Working, edited." }, msgs[2], msgs[3]];
    const redone = kindsOf(replaced).kinds;
    expect(redone.get(msgs[0]._id)).toBe(kinds.get(msgs[0]._id)!);
    expect(redone.get(msgs[2]._id)).not.toBe(kinds.get(msgs[2]._id)!);
    expect(redone.get(msgs[2]._id)).toEqual(kinds.get(msgs[2]._id)!);
  });
});
