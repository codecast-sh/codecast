import * as fs from "node:fs";
import * as os from "node:os";
import { spawnSync } from "./proc.js";

/** The name /etc/passwd gives a uid: `name:x:uid:…`, the first line that carries it, as getpwuid reads it. */
export function passwdName(passwd: string, uid: number): string | null {
  for (const line of passwd.split("\n")) {
    const [name, , id] = line.split(":");
    if (name && id === String(uid)) return name;
  }
  return null;
}

let known: string | undefined;

/**
 * The login name of the user this process runs as, read from its uid. Bun's os.userInfo().username is $USER, and the
 * word "unknown" when USER is unset, as cron leaves it. macOS and directory accounts are not in /etc/passwd: `id` knows them.
 */
export function osUserName(): string {
  if (known) return known;
  const uid = process.getuid?.();
  if (uid === undefined) return os.userInfo().username;
  let name: string | null = null;
  try { name = passwdName(fs.readFileSync("/etc/passwd", "utf-8"), uid); } catch { /* ask id */ }
  if (!name) {
    const id = spawnSync("id", ["-un"], { encoding: "utf-8", timeout: 5_000 });
    name = id.status === 0 ? String(id.stdout).trim() : null;
  }
  return (known = name || os.userInfo().username);
}
