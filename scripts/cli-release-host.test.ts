import { describe, expect, test } from "bun:test";
import { finalizeHost, freeMbOf } from "./cli-release-host";

const df = (kb: number) => `Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/root        507930276 455000000  ${kb}      90% /\n`;
const A = { where: "host:a", roomMb: 58_000 };
const B = { where: "host:b", roomMb: 10_000 };
/** Free MB per host; null for one that answers without a reading, absent for one that does not answer. */
const free = (mb: Record<string, number | null>) => async (where: string) => {
  if (!(where in mb)) throw new Error("no route");
  return mb[where]!;
};

describe("freeMbOf", () => {
  test("reads the available column, in whole MB", () => {
    expect(freeMbOf(df(58_000 * 1024 + 900))).toBe(58_000);
    expect(freeMbOf(`a line from the login shell\n${df(24 * 1024)}`)).toBe(24);
  });
  test("output with no reading is null", () => {
    expect(freeMbOf("")).toBeNull();
    expect(freeMbOf("df: /tmp: No such file or directory")).toBeNull();
  });
});

describe("finalizeHost", () => {
  test("the first host keeps the release at the room asked for, and the other is not read", async () => {
    expect(await finalizeHost(A, B, free({ "host:a": 58_000 }))).toEqual({ where: "host:a" });
  });
  test("one MB short sends it to the other at its room, saying why", async () => {
    const r = await finalizeHost(A, B, free({ "host:a": 57_999, "host:b": 10_000 }));
    expect(r.where).toBe("host:b");
    expect(r.why).toContain("57999 MB");
  });
  test("both short, or the other silent, leaves it on the first", async () => {
    const r = await finalizeHost(A, B, free({ "host:a": 57_999, "host:b": 9_999 }));
    expect(r.where).toBe("host:a");
    expect(r.why).toContain("9999 MB");
    expect((await finalizeHost(A, B, free({ "host:a": 57_999, "host:b": null }))).where).toBe("host:a");
    expect((await finalizeHost(A, B, free({ "host:a": 57_999 }))).where).toBe("host:a");
  });
  test("a first host that does not answer sends it to the other, whatever that has free", async () => {
    expect((await finalizeHost(A, B, free({ "host:b": 9_999 }))).where).toBe("host:b");
    expect((await finalizeHost(A, B, free({ "host:a": null, "host:b": 50_000 }))).where).toBe("host:b");
  });
  test("with no other host, or no room asked for, nothing is read", async () => {
    const never = () => { throw new Error("read"); };
    expect(await finalizeHost(A, undefined, never)).toEqual({ where: "host:a" });
    expect(await finalizeHost({ ...A, roomMb: 0 }, B, never)).toEqual({ where: "host:a" });
  });
});
