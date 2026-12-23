import { afterEach, describe, expect, test } from "bun:test";
import { cleanupFixtures, fixture } from "./test-helpers/machinePromptFixture";

afterEach(cleanupFixtures);

describe("the other-account dialog settle at the delivery site", () => {
  function watched() {
    const f = fixture();
    f.state.menu = null;
    const order: string[] = [];
    f.hooks.settled = (_target: string, skip: boolean) => { order.push(`settle:${skip}`); };
    f.hooks.input = () => { order.push("input"); };
    f.hooks.exec = async (args: string[]) => { if (args[0] === "capture-pane" && args.includes("-80")) order.push("capture-80"); };
    return { f, order };
  }

  test("a Claude delivery settles once, before the menu capture and before any input", async () => {
    const { f, order } = watched();
    await f.injectViaTmux("target:0.0", "continue", "claude");
    const settle = order.indexOf("settle:false");
    expect(order.filter((e) => e.startsWith("settle"))).toEqual(["settle:false"]);
    const firstInput = order.indexOf("input");
    expect(settle).toBeGreaterThanOrEqual(0);
    expect(settle).toBeLessThan(firstInput);
    expect(order.slice(settle, firstInput)).toContain("capture-80");
  }, 30_000); // loads the delivery path: 5 s is not enough on a busy machine

  test("a person's send anyway skips the answer, and another client is never settled", async () => {
    const forced = watched();
    forced.f.deps.setForcedPastDialog("m1", true);
    await forced.f.injectViaTmux("target:0.0", "continue", "claude", { delivery: { messageId: "m1", conversationId: "conv" } });
    expect(forced.order.filter((e) => e.startsWith("settle"))).toEqual(["settle:true"]);
    const other = watched();
    await other.f.injectViaTmux("target:0.0", "continue", "codex");
    expect(other.order.filter((e) => e.startsWith("settle"))).toEqual([]);
  });
});
