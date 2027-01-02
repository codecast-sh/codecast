import { expect, test } from "bun:test";
import { oauthApprovalCode as mintApprovalCode } from "@codecast/shared/contracts";
import { MintFlowControl } from "./mintFlowControl";

test("late verification cannot store a token or finish a newer mint", async () => {
  const flow = new MintFlowControl();
  const first = flow.begin(1, true)!;
  let release!: () => void;
  const verifying = new Promise<void>(r => release = r);
  const writes: number[] = [];
  const finish = (async () => { await verifying; await flow.run(async () => { if (flow.current(first)) writes.push(first); }); })();
  const second = await flow.run(async () => flow.begin(2, true)!);
  release(); await finish;
  expect(writes).toEqual([]);
  expect(flow.current(second)).toBe(true);
  expect(flow.begin(2, true)).toBeNull();
});

test("a cancellation received before the delayed start fences that start", () => {
  const flow = new MintFlowControl();
  expect(flow.cancel(2)).toBe(true);
  expect(flow.begin(2, true)).toBeNull();
  const next = flow.begin(3, true)!;
  expect(flow.cancel(2)).toBe(false);
  expect(flow.current(next)).toBe(true);
});

test("pane replacement waits for the preceding kill; errors do not wedge the queue", async () => {
  const flow = new MintFlowControl();
  let release!: () => void;
  const killing = new Promise<void>(r => release = r);
  const events: string[] = [];
  const first = flow.run(async () => { events.push("kill"); await killing; throw new Error("closed"); });
  const rejected = first.catch(error => error.message);
  const second = flow.run(async () => { events.push("start"); });
  await Promise.resolve(); expect(events).toEqual(["kill"]);
  release(); expect(await rejected).toBe("closed"); await second;
  expect(events).toEqual(["kill", "start"]);
});

test("only a single approval code can be sent to the terminal", () => {
  expect(mintApprovalCode(" code_123#state-456 \n")).toBe("code_123#state-456");
  for (const value of ["abc\nexit", "abc\x1b[", "", "$(id)", "https://example.com", "x".repeat(4097)]) {
    expect(() => mintApprovalCode(value)).toThrow("approval code");
  }
});

test("an attempt's ending runs whole before the next begins, and not at all once one has", async () => {
  const flow = new MintFlowControl();
  const events: string[] = [];
  const first = flow.begin(1, true)!;
  let release!: () => void;
  const saving = new Promise<void>(r => release = r);
  const ending = flow.whileCurrent(first, async () => { await saving; events.push("saved"); return "done"; });
  const second = flow.run(async () => { events.push("next"); return flow.begin(2, true)!; });
  release();
  expect(await ending).toBe("done");
  const late = await second.then(() => flow.whileCurrent(first, async () => { events.push("late"); return "done"; }));
  expect(late).toBeUndefined();
  expect(events).toEqual(["saved", "next"]);
});

test("a watcher that ends, or fails, frees the slot for its own attempt only", async () => {
  const flow = new MintFlowControl();
  const ended: string[] = [];
  const old = flow.begin(1, true)!;
  const held = Promise.withResolvers<void>();
  flow.supervise(old, held.promise, () => {}, () => ended.push("old"));
  const next = flow.begin(2, true)!;
  held.resolve(); await Bun.sleep(0);
  expect(ended).toEqual([]);
  expect(flow.current(next)).toBe(true);
  flow.supervise(next, Promise.reject(new Error("no pane")), (reason) => ended.push(reason), () => ended.push("next"));
  await Bun.sleep(0);
  expect(ended).toEqual(["no pane", "next"]);
  expect(flow.active).toBe(false);
});
