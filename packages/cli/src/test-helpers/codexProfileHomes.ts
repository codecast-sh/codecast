// A machine with saved Codex accounts, for the Codex profile tests: a
// temporary CODECAST_CODEX_HOME (the signed-in login) and CODECAST_DIR (the
// saved profiles), with logins built at runtime so no token-shaped literal is
// committed.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { invalidateCodexAccountsCache, profileDir, saveCodexProfile } from "../codexAccounts.js";
import { pointCodecastDir } from "./codecastDir.js";

const ENV_KEYS = ["CODECAST_CODEX_HOME", "CODECAST_DIR"] as const;

export function fakeToken(label: string): string {
  return `${label}-${Buffer.from(label).toString("hex")}`;
}

export function authJson(email: string, accountId: string): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      id_token: `${enc({ alg: "none" })}.${enc({ email })}.sig`,
      access_token: fakeToken("access"),
      refresh_token: fakeToken("refresh"),
      account_id: accountId,
    },
    last_refresh: "2026-07-30T00:00:00Z",
  });
}

export interface CodexMachine {
  root: string;
  /** The machine's own CODEX_HOME. */
  home: string;
  signIn(email: string, accountId: string): void;
  /** Save the signed-in account as profile `name`, with a config in its snapshot dir when given. */
  saveProfile(name: string, email: string, accountId: string, config?: string): void;
  restore(): void;
}

export function codexMachine(): CodexMachine {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-machine-"));
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  const home = path.join(root, "codex");
  process.env.CODECAST_CODEX_HOME = home;
  pointCodecastDir(path.join(root, "codecast"));
  invalidateCodexAccountsCache();
  const signIn = (email: string, accountId: string): void => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "auth.json"), authJson(email, accountId));
    invalidateCodexAccountsCache();
  };
  return {
    root,
    home,
    signIn,
    saveProfile(name, email, accountId, config) {
      signIn(email, accountId);
      saveCodexProfile(name);
      if (config !== undefined) fs.writeFileSync(path.join(profileDir(name), "config.toml"), config);
    },
    restore() {
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      invalidateCodexAccountsCache();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
