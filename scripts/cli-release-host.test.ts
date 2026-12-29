import { describe, expect, test } from "bun:test";
import { finalizeHost, freeGbOf } from "./cli-release-host";

const df = (kb: number) => `Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/root        507930276 455000000  ${kb}      90% /\n`;
const at = (gb: number | null) => async () => gb;

describe("freeGbOf", () => {
  test("reads the available column, in whole GB", () => {
    expect(freeGbOf(df(50 * 1024 * 1024 + 900_000))).toBe(50);
    expect(freeGbOf(`a line from the login shell\n${df(24 * 1024 * 1024)}`)).toBe(24);
  });
  test("output with no reading is null", () => {
    expect(freeGbOf("")).toBeNull();
    expect(freeGbOf("df: /tmp: No such file or directory")).toBeNull();
  });
});

describe("finalizeHost", () => {
  test("the first host keeps the release at the room asked for", async () => {
    expect(await finalizeHost("host:a", 25, "host:b", at(25))).toEqual({ where: "host:a" });
  });
  test("one GB short sends it to the other, saying why", async () => {
    const r = await finalizeHost("host:a", 25, "host:b", at(24));
    expect(r.where).toBe("host:b");
    expect(r.why).toContain("24 GB");
  });
  test("a host that does not answer sends it to the other", async () => {
    expect((await finalizeHost("host:a", 25, "host:b", at(null))).where).toBe("host:b");
    expect((await finalizeHost("host:a", 25, "host:b", () => Promise.reject(new Error("no route")))).where).toBe("host:b");
  });
  test("with no other host, or no room asked for, nothing is read", async () => {
    const never = () => { throw new Error("read"); };
    expect(await finalizeHost("host:a", 25, undefined, never)).toEqual({ where: "host:a" });
    expect(await finalizeHost("host:a", 0, "host:b", never)).toEqual({ where: "host:a" });
  });
});
