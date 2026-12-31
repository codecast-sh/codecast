// Folders with .env files of a test's own, reads of them that wait or fail on
// demand, and a server that records what reaches it. Every value is made up.
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SyncService } from "../syncService.js";

export const hiddenAs = (name: string) => `[redacted:known:${name}]`;
export const errorOf = (code: string) => Object.assign(new Error(code), { code });

export function envFolders(name: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
  const undo: Array<() => void> = [];
  let n = 0;
  return {
    root,
    home: path.join(root, "home"),
    configDir: path.join(root, "config"),
    /** A folder that is its own git root, with one value in its `.env`. */
    folder(file = ".env"): { dir: string; file: string; value: string } {
      const dir = path.join(root, `folder-${++n}`);
      fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
      const value = `made-up-${name}-${n}-72kd19`;
      fs.writeFileSync(path.join(dir, file), `SERVICE_PASSWORD=${value}\n`);
      return { dir, file: path.join(dir, file), value };
    },
    /** `meet` sees each call of an fs function first: it may throw, or return a promise to wait for. */
    intercept(target: object, method: string, meet: (file: string) => unknown) {
      const real = (target as any)[method];
      const spy = spyOn(target as any, method).mockImplementation(((file: any, ...rest: any[]) => {
        const met = meet(String(file));
        return met instanceof Promise ? met.then(() => real.call(target, file, ...rest)) : real.call(target, file, ...rest);
      }) as never);
      undo.push(() => spy.mockRestore());
      return spy;
    },
    restoreReads(): void {
      for (const step of undo.splice(0)) step();
    },
    remove(): void {
      this.restoreReads();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A real SyncService over a client that records what reaches the server. */
export function recordingServer() {
  const calls: Array<{ fn: string; args: any }> = [];
  const service = new SyncService({ convexUrl: "https://b.test", authToken: "t", userId: "u" });
  (service as any).client = {
    mutation: async (fn: string, args: any) => {
      calls.push({ fn, args: structuredClone(args) });
      if (fn === "conversations:createConversation") return `conv-${args.session_id}`;
      if (fn === "messages:addMessages") return { inserted: args.messages.length, ids: args.messages.map((_: unknown, i: number) => String(i)) };
      return true;
    },
    query: async () => null,
  };
  const sent = () => calls.filter((call) => call.fn === "messages:addMessages").flatMap((call) => call.args.messages.map((message: any) => message.content as string));
  return { service, calls, sent };
}
