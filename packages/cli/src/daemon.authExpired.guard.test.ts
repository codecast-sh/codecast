// A daemon whose sign-in is refused stops calling the server until `cast auth`.
//
// On 2026-12-07 one daemon whose account had been deleted kept running and sent
// about 6,000 rejected calls an hour to prod: log uploads (each failed call
// logged an error, and the upload of that error failed too) and the pending
// messages subscription, which reset its backoff the moment it re-registered
// and so resubscribed every second. The heartbeat already marks such a daemon
// authExpired after five 401s, and `cast auth` clears the flag and restarts it;
// these paths have to read the flag. A source guard holds that, because the
// paths live inside main() and cannot be driven alone.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(SRC, "daemon.ts"), "utf8");

function body(signature: string): string {
  const at = src.indexOf(signature);
  expect(at).toBeGreaterThan(-1);
  return src.slice(at, src.indexOf("\n}\n", at));
}

function block(start: string, end: string): string {
  const at = src.indexOf(start);
  expect(at).toBeGreaterThan(-1);
  const stop = src.indexOf(end, at);
  expect(stop).toBeGreaterThan(at);
  return src.slice(at, stop);
}

describe("refused sign-in quiets the daemon", () => {
  test("log uploads take their token from remoteLogToken, which reads authExpired", () => {
    expect(body("function remoteLogToken(")).toContain("readDaemonState().authExpired");
    expect(body("async function flushRemoteLogsViaHttp(")).toContain("remoteLogToken()");
    expect(body("function sendLogImmediate(")).toContain("remoteLogToken()");
  });

  test("a subscription error waits out authExpired before resubscribing", () => {
    const handler = block("const makeSubscriptionErrorHandler = ", "const setupSubscription = ");
    expect(handler).toContain("readDaemonState().authExpired");
  });

  test("the pending fallback poll skips while authExpired", () => {
    expect(block("const pollPendingNow = () => {", "setInterval(pollPendingNow")).toContain("readDaemonState().authExpired");
  });

  test("registering the pending subscription does not reset the backoff", () => {
    const setup = block("const setupSubscription = () => {", "} catch (err) {");
    const afterRegister = setup.slice(setup.indexOf("Pending messages subscription established"));
    expect(afterRegister).not.toContain("resetReconnectDelay()");
  });
});

describe("the pending subscription and its spread_after", () => {
  test("setting up the pending subscription closes the one it replaces before opening another", () => {
    const setup = block("const setupSubscription = () => {", "} catch (err) {");
    expect(setup.indexOf("unsubscribe()")).toBeGreaterThan(-1);
    expect(setup.indexOf("unsubscribe()")).toBeLessThan(setup.indexOf("subscriptionClient.onUpdate("));
  });

  test("a failed pending poll drops spread_after and resubscribes without it", () => {
    const poll = block("const pollPendingNow = () => {", "setInterval(pollPendingNow");
    expect(poll.slice(poll.indexOf(".catch("))).toContain("if (spreadAfter) { spreadAfter = undefined; setupSubscription(); }");
  });

  test("a stuck read or a busy delivery cannot hold the next queue page indefinitely", () => {
    const poll = block("const pollPendingNow = () => {", "setInterval(pollPendingNow");
    expect(poll).not.toContain("await handlePendingMessagesUpdate(messages)");
    expect(poll).toContain("await withTimeout(");
  });
});
