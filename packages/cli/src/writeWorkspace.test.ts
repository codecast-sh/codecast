// A session's writes go to its own workspace, whatever its shell's folder and
// whatever workspace its person has open. "Acme" is the session's; "Home" is
// the one the person has open.
// Run (from packages/cli): bun test src/writeWorkspace.test.ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { useCliHarness, type Harness } from "./externalDataCli.testHarness.js";
import { clearWorkspaceCache } from "./resolveWorkspace.js";

const FACTS = "/cli/workflows/workspace-facts";
const ROSTER = { teams: [{ _id: "acme", name: "Acme" }, { _id: "home", name: "Home" }], active_team_id: "home", user_id: "u1" };
const KIND = { prefix: "bug", name: "Bug", mod: "m", fields: {} };

const vault = { group: "vault", load: async () => (await import("./secrets/command.js")).registerVaultCommand as any };
const WRITES = [
  { ...vault, name: "vault add", argv: ["add", "probe", "--from-env", "WRITE_WORKSPACE_PROBE"], path: "/cli/vault/create", says: true },
  { ...vault, name: "vault request", argv: ["request", "probe", "--why", "a test"], path: "/cli/vault/request", says: true },
  { group: "mcp", load: async () => (await import("./mcpCommand.js")).registerMcpCommand as any, name: "mcp add", argv: ["add", "probe", "https://mcp.example.com"], path: "/cli/mcp/add", says: true },
  { group: "obj", load: async () => (await import("./objCommand.js")).registerObjCommand as any, name: "obj new", argv: ["new", "bug", "A probe"], path: "/cli/objects/create", says: false },
];

for (const w of WRITES) {
  describe(w.name, () => {
    const h: Harness = useCliHarness(w.group, w.load);
    let dir = "";
    const realConfigDir = process.env.CODECAST_DIR;
    const stamp = (workspace: string | null | Response) => {
      h.answer = (p) => p === "/cli/teams" ? ROSTER : p === FACTS ? (workspace instanceof Response ? workspace : { workspace })
        : p === "/cli/objects/kinds" ? { kinds: [KIND] } : p === "/cli/vault/list" ? []
        : { _id: "x", short_id: "x-1", name: "probe", host: "mcp.example.com", title: "A probe", status: "requested" };
    };
    const landed = () => {
      const body = h.calls.find((c) => c.path === w.path)?.body;
      // The object route takes no team as the person's own workspace; the others are told outright.
      return body && (body.team_id ?? (body.personal || w.group === "obj" ? "personal" : "unsaid"));
    };
    /** Stand in a checkout whose profile names Acme, or in a folder with none. */
    const standIn = (profile: boolean) => {
      const at = path.join(dir, profile ? "repo" : "scratch");
      fs.mkdirSync(path.join(at, ".git"), { recursive: true });
      if (profile) {
        fs.mkdirSync(path.join(at, ".codecast"));
        fs.writeFileSync(path.join(at, ".codecast", "line.toml"), `[line]\nteam = "Acme"\n`);
      }
      process.env.CODECAST_CWD = at;
    };
    beforeEach(() => {
      clearWorkspaceCache();
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "write-workspace-"));
      process.env.CODECAST_DIR = dir;
      process.env.WRITE_WORKSPACE_PROBE = "made-up";
      standIn(false);
    });
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      delete process.env.WRITE_WORKSPACE_PROBE;
      if (realConfigDir === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = realConfigDir;
    });

    test("a session's write goes to its own team while its person has another one open, and says so", async () => {
      stamp("team:acme");
      await h.run(...w.argv);
      expect(landed()).toBe("acme");
      if (w.says) expect(h.out()).toContain("in Acme");
    });

    test("a session started in a checkout whose shell has since moved elsewhere still writes to its own team", async () => {
      standIn(true);
      standIn(false);
      stamp("team:acme");
      await h.run(...w.argv);
      expect(landed()).toBe("acme");
    });

    test("a session's own team comes before the profile of the checkout it stands in", async () => {
      standIn(true);
      stamp("team:home");
      await h.run(...w.argv);
      expect(landed()).toBe("home");
    });

    test("a personal session writes to its person's own workspace", async () => {
      stamp("personal");
      await h.run(...w.argv);
      expect(landed()).toBe("personal");
    });

    for (const [why, answer] of [["the server knows no such session", () => null], ["the server cannot say", () => new Response("{}", { status: 500 })], ["it is a team its person has left", () => "team:gone"]] as const) {
      test(`nothing is saved when ${why}: the refusal lists the teams and names --team`, async () => {
        stamp(answer());
        await expect(h.run(...w.argv)).rejects.toThrow("exit 1");
        expect(landed()).toBeUndefined();
        expect(h.out()).toMatch(/could not be read\. Pass --team <name\|id>:\n\s+Acme\s+acme\n\s+Home\s+home\n\s+personal/);
      });
    }

    test("--team wins over the session's own, and asks nothing about the session", async () => {
      stamp("team:acme");
      await h.run(...w.argv, "--team", "Home");
      expect(landed()).toBe("home");
      expect(h.calls.some((c) => c.path === FACTS)).toBe(false);
    });

    test("a person's own shell keeps its order", async () => {
      h.callingSession = undefined;
      stamp("team:acme");
      await h.run(...w.argv);
      expect(landed()).toBe("home");
      if (w.group === "obj") return;
      h.calls.length = 0;
      standIn(true);
      await h.run(...w.argv);
      expect(landed()).toBe("acme");
    });
  });
}

test("an agent that names no session is refused, never read as its person", async () => {
  const { writerStamp } = await import("./writeWorkspace.js");
  const post = async () => ({ workspace: "team:acme" });
  expect(await writerStamp(post, undefined, () => true)).toBeNull();
  expect(await writerStamp(post, undefined, () => false)).toBeUndefined();
});
