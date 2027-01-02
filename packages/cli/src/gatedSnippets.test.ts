import { describe, expect, test } from "bun:test";
import { planGatedSnippets, undecidedAfterOff } from "./gatedSnippets";

describe("planGatedSnippets", () => {
  test("first observation applies every reported slug that disagrees with the machine", () => {
    const plan = planGatedSnippets(undefined, { chat: false, calls: true }, { chat_enabled: true });
    expect(plan.actions).toEqual([
      { slug: "chat", enable: false },
      { slug: "calls", enable: true },
    ]);
    expect(plan.next).toEqual({ chat: false, calls: true });
  });

  test("a report identical to the last one is a no-op, even when the local flag disagrees", () => {
    // Human hand-disabled chat after the team turned it on: leave it alone.
    const plan = planGatedSnippets({ chat: true, calls: false }, { chat: true, calls: false }, { chat_enabled: false });
    expect(plan.actions).toEqual([]);
    expect(plan.next).toEqual({ chat: true, calls: false });
  });

  test("a flip acts, and a slug already in the wanted state is recorded without an action", () => {
    const plan = planGatedSnippets({ chat: true, calls: false }, { chat: false, calls: true }, { chat_enabled: false, calls_enabled: false });
    expect(plan.actions).toEqual([{ slug: "calls", enable: true }]);
    expect(plan.next).toEqual({ chat: false, calls: true });
  });

  test("an unknown slug is recorded but never acted on", () => {
    const plan = planGatedSnippets({}, { future: true }, {});
    expect(plan.actions).toEqual([]);
    expect(plan.next).toEqual({ future: true });
  });
});

describe("texting follows the paired phone", () => {
  const actions = (prev: Record<string, boolean> | undefined, texting: boolean, flag?: boolean) =>
    planGatedSnippets(prev, { texting }, flag === undefined ? {} : { texting_enabled: flag }).actions;

  test("a paired phone turns it on where nobody decided, and then leaves it alone", () => {
    expect(actions({ texting: false }, true)).toEqual([{ slug: "texting", enable: true }]);
    expect(actions({ texting: true }, true, true)).toEqual([]);
  });

  test("turns on after an update, when the older binary had already recorded the phone", () => {
    expect(actions({ texting: true }, true)).toEqual([{ slug: "texting", enable: true }]);
  });

  test("a person's off stays off, through unpairing and pairing again", () => {
    expect(actions({ texting: true }, true, false)).toEqual([]);
    expect(actions({ texting: true }, false, false)).toEqual([]);
    expect(actions({ texting: false }, true, false)).toEqual([]);
  });

  test("unpairing or STOP turns it off, and that off is not taken for the person's", () => {
    expect(actions({ texting: true }, false, true)).toEqual([{ slug: "texting", enable: false }]);
    expect(undecidedAfterOff("texting")).toBe("texting_enabled");
    expect(undecidedAfterOff("chat")).toBeNull();
  });

  test("no phone and nothing installed does nothing", () => {
    expect(actions(undefined, false)).toEqual([]);
  });
});
