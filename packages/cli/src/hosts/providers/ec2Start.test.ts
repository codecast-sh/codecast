import { describe, expect, test } from "bun:test";
import type { CloudHost } from "../../browser/cloudHost.js";
import { bootEc2, HostCannotStart, HostGone, hostUnreachable } from "./ec2Start.js";

// bootEc2's StartInstances refusal decides whether a move off this host goes on
// without its files (migrate/runner.ts), so only an account block may count as
// a host that cannot start; every other error must reach the caller unchanged.

const HOST: CloudHost = { id: "i-0abc", provider: "aws", region: "us-east-1", platform: "darwin", user: "ec2-user", keyPath: "/k" };
const hooks = { onProgress: () => {}, onPhase: () => {} };
const stoppedThen = (startError: Error) => ({
  describe: () => ({ State: { Name: "stopped" } }),
  start: () => { throw startError; },
  healSecurityGroup: false,
});

async function bootError(startError: Error): Promise<unknown> {
  try {
    await bootEc2(HOST, stoppedThen(startError), hooks);
  } catch (err) {
    return err;
  }
  throw new Error("bootEc2 did not throw");
}

describe("bootEc2 on a stopped host whose start is refused", () => {
  test("an account block raises HostCannotStart, which counts as unreachable", async () => {
    for (const message of [
      "An error occurred (Blocked) when calling the StartInstances operation: This account is currently blocked and not recognized as a valid account.",
      "An error occurred (AuthFailure) when calling the StartInstances operation: This account is not recognized as a valid account.",
    ]) {
      const err = await bootError(new Error(message));
      expect(err).toBeInstanceOf(HostCannotStart);
      expect(String((err as Error).message)).toContain("i-0abc cannot be started");
      expect(hostUnreachable(err)).toBe(true);
    }
  });

  test("throttling, an expired SSO token and capacity errors are rethrown unchanged", async () => {
    for (const message of [
      "An error occurred (RequestLimitExceeded) when calling the StartInstances operation: Request limit exceeded.",
      "Error when retrieving token from sso: Token has expired and refresh failed",
      "An error occurred (InsufficientInstanceCapacity) when calling the StartInstances operation",
    ]) {
      const original = new Error(message);
      const err = await bootError(original);
      expect(err).toBe(original);
      expect(hostUnreachable(err)).toBe(false);
    }
  });

  test("a terminated instance is HostGone, also unreachable", async () => {
    const err = await bootEc2(HOST, { describe: () => null, start: () => {}, healSecurityGroup: false }, hooks).catch((e) => e);
    expect(err).toBeInstanceOf(HostGone);
    expect(hostUnreachable(err)).toBe(true);
  });
});
