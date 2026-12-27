import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isolateCodecastDir } from "../test-helpers/codecastDir.js";
import { sshSocketPath } from "./sshSocket.js";

const home = isolateCodecastDir("cast-sshsock-");
afterAll(() => home.restore());

test("a control socket lies in a folder only this user can enter, within a socket path's length", () => {
  const short = sshSocketPath("ssh", { user: "u", address: "1.2.3.4" });
  expect(fs.statSync(path.dirname(short)).mode & 0o777).toBe(0o700);
  const long = sshSocketPath("cdp", { user: "someone", address: "a-very-long-host-name.internal.region.example.com" });
  const other = sshSocketPath("vnc", { user: "someone", address: "a-very-long-host-name.internal.region.example.com" });
  expect(path.dirname(long)).toBe(path.dirname(short));
  expect(path.basename(long).length).toBe(16);
  expect(long).not.toBe(other);
});
