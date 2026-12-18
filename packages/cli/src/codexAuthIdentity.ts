// The identity of the login a CODEX_HOME holds (split out of codexAppServer.ts).

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** Codex caches the login identity when app-server starts. A later `codex
 * login` can replace auth.json while that process still holds the old account.
 * Only the identity matters here: ordinary token rotation for the same account
 * is handled by Codex itself. Undefined means an unreadable or partial file,
 * which is not evidence that the account changed. */
export function codexAuthIdentity(home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")): string | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(home, "auth.json"), "utf-8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "signed-out" : undefined;
  }
  try {
    const auth = JSON.parse(raw);
    if (!auth || typeof auth !== "object") return undefined;
    const accountId = auth.tokens?.account_id;
    if (auth.auth_mode === "chatgpt" || (auth.auth_mode == null && typeof accountId === "string" && accountId)) {
      return typeof accountId === "string" && accountId ? `chatgpt:${accountId}` : undefined;
    }
    return typeof auth.auth_mode === "string" ? auth.auth_mode : undefined;
  } catch {
    return undefined;
  }
}
