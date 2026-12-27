import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { devSessionFile } from "@codecast/shared/contracts/devSession";
import { devSessionSecret, signInPage } from "./devSignIn.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-sign-in-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const record = (port: number, pid: number) => {
  fs.mkdirSync(path.join(dir, "dev-session"), { recursive: true });
  fs.writeFileSync(devSessionFile(dir, port), JSON.stringify({ pid, secret: "invented" }));
};

test("only a running dev server on this machine has a secret to pass on", () => {
  record(3207, process.pid);
  record(3208, 2 ** 30);
  expect(devSessionSecret("http://localhost:3207/inbox", dir)).toBe("invented");
  expect(devSessionSecret("http://127.0.0.1:3207", dir)).toBe("invented");
  record(3201, process.pid);
  expect(devSessionSecret("https://local.1.codecast.sh/inbox", dir)).toBe("invented");
  expect(devSessionSecret("https://local.codecast.sh/inbox", dir)).toBeNull();
  expect(devSessionSecret("http://localhost:3208", dir)).toBeNull();
  expect(devSessionSecret("http://localhost:3209", dir)).toBeNull();
  expect(devSessionSecret("http://example.com:3207", dir)).toBeNull();
  expect(devSessionSecret("https://codecast.sh", dir)).toBeNull();
});

/** A page whose app boots on the second look, then answers as `signIn` says. */
function page(origin: string, signIn: (secret: string) => string | null, startsSignedOut = true) {
  let looks = 0;
  let state = startsSignedOut ? "signed-out" : "ready";
  const sent: string[] = [];
  const conn = {
    send: async (_method: string, params: { expression: string }) => {
      const js = params.expression;
      sent.push(js);
      const value = (v: unknown) => ({ result: { type: typeof v, value: v } });
      if (js.includes("location.reload()")) { looks = 0; state = "ready"; return value(null); }
      const call = /__castDevSignIn\("([^"]+)"\)/.exec(js);
      if (call) return value(signIn(call[1]!));
      if (!js.includes(JSON.stringify(origin))) return value("elsewhere");
      return value(looks++ === 0 ? "wait" : state);
    },
  };
  return { conn: conn as never, sent };
}

test("a signed-out page is given the secret, reloaded, and waited for", async () => {
  const seen: string[] = [];
  const { conn, sent } = page("http://localhost:3207", (s) => (seen.push(s), null));
  expect(await signInPage(conn, "s", "http://localhost:3207", "invented")).toContain("signed in");
  expect(seen).toEqual(["invented"]);
  expect(sent.filter((js) => js.includes("location.reload()")).length).toBe(1);
});

test("a page already signed in, or on another origin, never sees the secret", async () => {
  for (const [origin, signedOut] of [["http://localhost:3207", false], ["http://localhost:9999", true]] as const) {
    const { conn, sent } = page(origin, () => null, signedOut);
    expect(await signInPage(conn, "s", "http://localhost:3207", "invented")).toBeNull();
    expect(sent.join()).not.toContain("invented");
  }
});

test("a server that refuses says why, without a reload", async () => {
  const { conn, sent } = page("http://localhost:3207", () => "no admin key");
  expect(await signInPage(conn, "s", "http://localhost:3207", "invented")).toBe("signed out: no admin key");
  expect(sent.join()).not.toContain("reload");
});
