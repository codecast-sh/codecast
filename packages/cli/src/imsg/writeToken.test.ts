import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureImsgWriteToken, readImsgWriteToken } from "./writeToken.js";

test("the write token is made once, kept, private to the person, and a malformed file reads as none", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "imsg-token-")), "imsg-write.token");
  expect(readImsgWriteToken(file)).toBeNull();
  const token = ensureImsgWriteToken(file);
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(ensureImsgWriteToken(file)).toBe(token);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  fs.writeFileSync(file, "short");
  expect(readImsgWriteToken(file)).toBeNull();
});
