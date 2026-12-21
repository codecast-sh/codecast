import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { EPHEMERAL_PORT_RANGE, portRange } from "./executor";

describe("a slot's ephemeral ports", () => {
  test("/proc's tab-separated range reads as the setting's form", () => {
    expect(portRange("49152\t60999\n")).toBe(EPHEMERAL_PORT_RANGE);
    expect(portRange("32768\t60999\n")).not.toBe(EPHEMERAL_PORT_RANGE);
    expect(portRange("")).toBe("");
  });

  test("start above every fixed port a test reserves, and match what the host script sets at boot", () => {
    const [low] = EPHEMERAL_PORT_RANGE.split(" ").map(Number);
    expect(low).toBeGreaterThan(42999);
    const hostScript = readFileSync(path.join(import.meta.dir, "../../../../scripts/ci/ci-pool-hosts.sh"), "utf-8");
    expect(hostScript).toContain(`ip_local_port_range="${EPHEMERAL_PORT_RANGE}"`);
  });
});
