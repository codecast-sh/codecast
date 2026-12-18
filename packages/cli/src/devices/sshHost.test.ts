import { describe, expect, test } from "bun:test";
import { sshHostIntent } from "./sshHost";

describe("sshHostIntent", () => {
  test("a bare device reads the saved host and never clears it", () => {
    expect(sshHostIntent(undefined, {})).toEqual({ kind: "show" });
    expect(sshHostIntent("  ", {})).toEqual({ kind: "show" });
  });

  test("a host sets it", () => {
    expect(sshHostIntent("ubuntu@10.0.0.4", {})).toEqual({ kind: "set", host: "ubuntu@10.0.0.4" });
  });

  test("clearing takes --clear", () => {
    expect(sshHostIntent(undefined, { clear: true })).toEqual({ kind: "clear" });
  });

  test("a host and --clear together are refused", () => {
    expect(sshHostIntent("box", { clear: true }).kind).toBe("error");
  });
});
