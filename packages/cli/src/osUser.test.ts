import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { osUserName, passwdName } from "./osUser";

const me = execFileSync("id", ["-un"], { encoding: "utf-8" }).trim();

/** What `body` prints in a fresh process whose USER is `user`, unset when null, as cron starts one. */
function under(user: string | null, body: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.USER;
  if (user) env.USER = user;
  return execFileSync(process.execPath, ["-e", body], { cwd: import.meta.dir, env, encoding: "utf-8" }).trim();
}

describe.skipIf(process.platform === "win32")("osUserName", () => {
  test("names the user by uid, whatever USER says", () => {
    expect(osUserName()).toBe(me);
    const print = `console.log(require("./osUser.ts").osUserName())`;
    expect(under(null, print)).toBe(me);
    expect(under("someone-else", print)).toBe(me);
  });

  test("a passwd line is matched on its uid alone, the first one winning", () => {
    const passwd = "root:x:0:0::/root:/bin/sh\nann:x:1000:1000::/home/ann:/bin/sh\nann2:x:1000:1000::/:/bin/sh\nbob:x:10:1000::/:/bin/sh\n";
    expect(passwdName(passwd, 1000)).toBe("ann");
    expect(passwdName(passwd, 10)).toBe("bob");
    expect(passwdName(passwd, 7)).toBeNull();
  });

  // A cast run from cron missed the unit and started a second daemon beside it, outside systemd and its memory limits (ct-116562).
  test.skipIf(process.platform !== "linux")("a command with no USER finds the system unit that runs this user's daemon", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-"));
    try {
      fs.writeFileSync(path.join(dir, "codecast-daemon.service"), `[Service]\nUser=${me}\nExecStart=/usr/local/bin/cast _daemon\n`);
      expect(under(null, `console.log(require("./systemdDaemonUnit.ts").findSystemDaemonUnit(undefined, ${JSON.stringify(dir)}))`)).toBe("codecast-daemon.service");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
