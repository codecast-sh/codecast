/**
 * The Messages service's write token. The helper's `imsg serve` answers
 * send, react and copyAttachment only to a client presenting it
 * (@platform/imsg WRITE_METHODS), so a process that reaches the socket
 * without codecast's approval step (an agent running `imsg send` itself)
 * can read but never send. The daemon makes it when it starts the service
 * and hands it to the helper in IMSG_WRITE_TOKEN; the CLI reads it from this
 * file, 0600 in the person's codecast dir, when it sends.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";

export const imsgWriteTokenPath = (): string => codecastPath("imsg-write.token");

/** The token, or null before the service was ever started from this machine. */
export function readImsgWriteToken(file = imsgWriteTokenPath()): string | null {
  try {
    const token = fs.readFileSync(file, "utf-8").trim();
    return /^[a-f0-9]{64}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

/** The token, made once and kept, so a running service and later CLI calls agree. */
export function ensureImsgWriteToken(file = imsgWriteTokenPath()): string {
  const existing = readImsgWriteToken(file);
  if (existing) return existing;
  const token = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, token + "\n", { mode: 0o600, flag: "wx" });
    return token;
  } catch {
    // Another process made it first: theirs is the one the service holds.
    return readImsgWriteToken(file) ?? token;
  }
}
