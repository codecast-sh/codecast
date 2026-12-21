// Which server a command talks to: the flag, the folder rule, and the cases
// that must never fall back to the default server.

import { describe, expect, test } from "bun:test";
import { chooseServer, takeServerFlag, type ChooseInput } from "./choose.js";
import type { ReadStore } from "./store.js";

const store = (over: Partial<ReadStore> = {}): ReadStore => ({
  servers: { work: { url: "https://work.convex.cloud", auth_token: "enc", user_id: "u-w", team_id: "t-w", web_url: "https://web.work.example" }, lab: { url: "https://lab.convex.cloud", auth_token: "enc" } },
  rules: [{ path_prefix: "/srv/work", server: "work" }, { path_prefix: "/srv/lab", server: "lab" }, { path_prefix: "/srv/work/public", server: "default" }],
  problems: [],
  ...over,
});

const input = (argv: string[], over: Partial<ChooseInput> = {}): ChooseInput => ({
  argv: ["bun", "cast", ...argv],
  env: {},
  cwd: "/home/me",
  store: store(),
  defaultUrl: "https://me.example",
  policyLocked: false,
  tokenOf: (name) => (name === "work" ? "bearer-work" : name === "lab" ? "bearer-lab" : undefined),
  ...over,
});

describe("--server is taken out of argv", () => {
  test("both spellings, and the rest of argv is left as it was", () => {
    expect(takeServerFlag(["bun", "cast", "feed", "--server", "work", "-n", "3"])).toMatchObject({ value: "work", argv: ["bun", "cast", "feed", "-n", "3"], command: "feed" });
    expect(takeServerFlag(["bun", "cast", "feed", "--server=work"])).toMatchObject({ value: "work", argv: ["bun", "cast", "feed"] });
  });

  test("`cast server ...` keeps its own --server, and what follows -- is never touched", () => {
    const own = ["bun", "cast", "server", "headers", "set", "X", "--server", "https://x.example"];
    expect(takeServerFlag(own)).toEqual({ value: undefined, argv: own, command: "server" });
    const after = ["bun", "cast", "exec", "--", "tool", "--server", "x"];
    expect(takeServerFlag(after).argv).toEqual(after);
  });
});

describe("the folder rule picks the server", () => {
  test("a folder under a rule uses that server's address, token and identity, and the longest rule wins", () => {
    const c = chooseServer(input(["feed"], { cwd: "/srv/work/app" }));
    expect(c.kind).toBe("select");
    if (c.kind === "select") expect(c.server).toMatchObject({ name: "work", url: "https://work.convex.cloud", token: "bearer-work", userId: "u-w", teamId: "t-w", via: "the rule for /srv/work" });
    expect(chooseServer(input(["feed"], { cwd: "/srv/work/public/site" })).kind).toBe("none");
    expect(chooseServer(input(["feed"], { cwd: "/srv/lab" })).kind).toBe("select");
  });

  test("a folder no rule covers uses the default server", () => {
    expect(chooseServer(input(["feed"], { cwd: "/home/me/other" })).kind).toBe("none");
  });

  test("a machine with no extra server never selects, whatever the folder", () => {
    expect(chooseServer(input(["feed"], { store: store({ servers: {}, rules: [] }), cwd: "/srv/work" })).kind).toBe("none");
  });

  test("machine and sign-in commands and the version always use the default server", () => {
    for (const argv of [["config"], ["auth"], ["login", "tok"], ["restart"], ["server", "ls"], ["--version"]]) {
      expect(chooseServer(input(argv, { cwd: "/srv/work/app" })).kind).toBe("none");
    }
  });

  test("commands that belong to the default server's account use it in every folder and refuse --server", () => {
    for (const cmd of ["cloud", "hosts", "devices", "vault", "datasync", "remote", "imsg"]) {
      expect(chooseServer(input([cmd, "ls"], { cwd: "/srv/work/app" })).kind).toBe("none");
      expect(chooseServer(input([cmd, "ls", "--server", "work"])).kind).toBe("error");
    }
  });

  test("help names the folder's server even when this machine is not signed in to it, and never fails", () => {
    const c = chooseServer(input(["feed", "--help"], { cwd: "/srv/work/app", tokenOf: () => undefined }));
    expect(c.kind === "select" && [c.server.name, c.server.token]).toEqual(["work", ""]);
    expect(chooseServer(input(["feed", "--help"], { cwd: "/srv/work/app", store: store({ problems: ["x"] }) })).kind).toBe("none");
    expect(chooseServer(input(["feed", "--help", "--server", "nope"])).kind).toBe("none");
  });

  test("a server this machine is not signed in to is an error naming it and the fix, never the default", () => {
    const c = chooseServer(input(["feed"], { cwd: "/srv/work/app", tokenOf: () => undefined }));
    expect(c).toMatchObject({ kind: "error" });
    if (c.kind === "error") expect(c.message).toContain("cast server login work");
  });

  test("rules that cannot be applied hold back the folders they cover, and leave the others alone", () => {
    const broken = store({ problems: ["two rules for /srv/work (work and lab): a folder has one server"] });
    const held = chooseServer(input(["feed"], { store: broken, cwd: "/srv/work/app" }));
    expect(held.kind).toBe("error");
    if (held.kind === "error") expect(held.message).toContain("two rules for /srv/work");
    expect(chooseServer(input(["feed"], { store: broken, cwd: "/home/me" })).kind).toBe("none");
  });

  test("a policy that sets the server turns extra servers off: a covered folder is an error", () => {
    expect(chooseServer(input(["feed"], { policyLocked: true, cwd: "/srv/work/app" })).kind).toBe("error");
    expect(chooseServer(input(["feed"], { policyLocked: true, cwd: "/home/me" })).kind).toBe("none");
  });
});

describe("--server overrides the folder rule", () => {
  test("by name or by address, and `default` goes back to the default", () => {
    const byName = chooseServer(input(["feed", "--server", "lab"], { cwd: "/srv/work/app" }));
    expect(byName.kind === "select" && byName.server.name).toBe("lab");
    const byUrl = chooseServer(input(["feed", "--server", "https://work.convex.cloud/"]));
    expect(byUrl.kind === "select" && byUrl.server.name).toBe("work");
    expect(chooseServer(input(["feed", "--server", "default"], { cwd: "/srv/work/app" })).kind).toBe("none");
    expect(chooseServer(input(["feed", "--server", "https://me.example"], { cwd: "/srv/work/app" })).kind).toBe("none");
  });

  test("an unknown server is an error that lists the known ones", () => {
    const c = chooseServer(input(["feed", "--server", "nope"]));
    expect(c.kind).toBe("error");
    if (c.kind === "error") expect(c.message).toContain("default, work, lab");
  });

  test("a sign-in or machine command refuses it, so no credential command quietly targets another server", () => {
    for (const cmd of ["config", "auth", "login", "restart"]) expect(chooseServer(input([cmd, "--server", "work"])).kind).toBe("error");
  });

  test("the environment variable does the same for a child process, and the flag beats it", () => {
    const viaEnv = chooseServer(input(["feed"], { env: { CODECAST_SERVER: "lab" } }));
    expect(viaEnv.kind === "select" && viaEnv.server.via).toBe("CODECAST_SERVER");
    const flag = chooseServer(input(["feed", "--server", "work"], { env: { CODECAST_SERVER: "lab" } }));
    expect(flag.kind === "select" && flag.server.name).toBe("work");
  });

  test("rules that cannot be applied refuse it too", () => {
    expect(chooseServer(input(["feed", "--server", "work"], { store: store({ problems: ["x"] }) })).kind).toBe("error");
  });
});

describe("a command run inside a session follows the session's server", () => {
  test("the ledger's server wins over the folder rule, and a default session keeps the default inside a ruled folder", () => {
    const c = chooseServer(input(["feed"], { cwd: "/home/me/other", pinned: "work" }));
    expect(c.kind).toBe("select");
    if (c.kind === "select") expect(c.server).toMatchObject({ name: "work", via: "the session's server (work)" });
    expect(chooseServer(input(["feed"], { cwd: "/srv/work/app", pinned: "default" })).kind).toBe("none");
    const lab = chooseServer(input(["feed"], { cwd: "/srv/work/app", pinned: "lab" }));
    expect(lab.kind === "select" && lab.server.name).toBe("lab");
  });

  test("--server still overrides it, and a machine command ignores it", () => {
    const c = chooseServer(input(["feed", "--server", "default"], { cwd: "/srv/work/app", pinned: "work" }));
    expect(c.kind).toBe("none");
    expect(chooseServer(input(["config"], { pinned: "work" })).kind).toBe("none");
  });

  test("a session pinned to a server that is not stored, not signed in to, or off by policy is an error naming it, never the default", () => {
    const gone = chooseServer(input(["feed"], { pinned: "gone" }));
    expect(gone.kind === "error" && gone.message).toContain("server gone");
    const out = chooseServer(input(["feed"], { pinned: "work", tokenOf: () => undefined }));
    expect(out.kind === "error" && out.message).toContain("not signed in to server work");
    const policy = chooseServer(input(["feed"], { pinned: "work", policyLocked: true }));
    expect(policy.kind === "error" && policy.message).toContain("this session syncs to server work");
    const broken = chooseServer(input(["feed"], { pinned: "work", store: store({ problems: ["two rules for /x"] }) }));
    expect(broken.kind === "error" && broken.message).toContain("this session syncs to server work");
  });

  test("with no server stored at all, a session pinned to an extra one is still refused", () => {
    const c = chooseServer(input(["feed"], { pinned: "work", store: { servers: {}, rules: [], problems: [] } }));
    expect(c.kind).toBe("error");
  });

  test("the daemon, its watchdog and its workers never take a server from the environment, even an unknown one", () => {
    for (const verb of ["_daemon", "_watchdog", "_worker"]) {
      expect(chooseServer(input([verb], { env: { CODECAST_SERVER: "no-such-server" } })).kind).toBe("none");
      expect(chooseServer(input([verb, "probe"], { env: { CODECAST_SERVER: "work" } })).kind).toBe("none");
      const flag = chooseServer(input([verb, "--server", "work"]));
      expect(flag.kind).toBe("error");
    }
  });
});
