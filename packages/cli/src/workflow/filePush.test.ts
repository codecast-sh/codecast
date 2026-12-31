import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { filePushBody } from "./filePush.js";

// A save names the repository its file's checkout is a clone of (workflows.repository), never the remote's credentials.
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function checkout(remote?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "file-push-"));
  dirs.push(dir);
  const git = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  git("init", "-q");
  if (remote) git("remote", "add", "origin", remote);
  fs.mkdirSync(path.join(dir, "line"));
  const file = path.join(dir, "line", "fix.cast");
  fs.writeFileSync(file, `digraph fix { start [shape=Mdiamond]; exit [shape=Msquare]; start -> exit }`);
  return file;
}

describe("what a save says of the repository", () => {
  test("its checkout's remote, with no credential in the body", async () => {
    const secret = "gho_" + "secret";
    const { body } = await filePushBody(checkout(`https://x-access-token:${secret}@github.com/Acme/Product.git`), "dev");
    expect(body.repository).toBe("github.com/acme/product");
    expect(JSON.stringify(body)).not.toContain(secret);
  });

  test("nothing for a checkout with no remote, or one cloned from this machine", async () => {
    for (const remote of [undefined, "/srv/deploy/repo"]) expect((await filePushBody(checkout(remote), "dev")).body).not.toHaveProperty("repository");
  });
});
