import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import { registerPrCommand } from "./prCommand.js";
import { postShepherd, wakesNotTaken, wakesText } from "./prShepherdWakes.js";

describe("what the server said about what wakes it", () => {
  test("no option asked, nothing to check", () => {
    expect(wakesNotTaken(undefined, { wakes: "work" })).toBeNull();
    expect(wakesNotTaken(undefined, undefined)).toBeNull();
  });
  test("the answer that names the choice is taken", () => {
    expect(wakesNotTaken("everything", { wakes: "everything" })).toBeNull();
    expect(wakesNotTaken("work", { wakes: "work" })).toBeNull();
  });
  test("an answer with no choice is an older server that dropped it: not taken, and it says why", () => {
    expect(wakesNotTaken("everything", {})).toContain("does not know --wake yet");
    expect(wakesNotTaken("everything", undefined)).toContain("does not know --wake yet");
  });
  test("a different answer is not taken either", () => {
    expect(wakesNotTaken("everything", { wakes: "work" })).toBe("the server answered what needs work, not everything");
  });
  test("a person reads the choice in words", () => {
    expect(wakesText("everything")).toBe("everything");
    expect(wakesText("work")).toBe("what needs work");
    expect(wakesText(undefined)).toBe("what needs work");
  });
});

const SITE = "https://x.test";
const realFetch = globalThis.fetch;
let bodies: any[] = [];
let answer: (path: string) => Response = () => new Response("{}");
let out: string[] = [];
let err: string[] = [];
let exitCode: number | undefined;
const deps = { getCliEndpoint: () => ({ siteUrl: SITE, apiToken: "t" }), detectCurrentSessionId: () => "jx7mine" } as any;

beforeEach(() => {
  bodies = []; out = []; err = []; exitCode = undefined;
  process.exitCode = undefined;
  globalThis.fetch = (async (url: string | URL | Request, init: RequestInit) => {
    const path = String(url).slice(SITE.length);
    const { api_token: _t, device_id: _d, ...body } = JSON.parse(String(init.body));
    bodies.push({ path, body });
    return answer(path);
  }) as typeof fetch;
  spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(" ")); });
  spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.map(String).join(" ")); });
  spyOn(process, "exit").mockImplementation(((code?: number) => { exitCode = code; throw new Error("exit"); }) as any);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  (console.log as any).mockRestore?.();
  (console.error as any).mockRestore?.();
  (process.exit as any).mockRestore?.();
  process.exitCode = undefined;
});

const shepherdAnswer = (shepherd: Record<string, unknown>) => () =>
  new Response(JSON.stringify({ pull_request: { repository: "codecast-sh/codecast", number: 12, shepherd: { session_short_id: "jx7mine", enabled: true, ...shepherd } } }), { status: 200 });

async function cast(...argv: string[]) {
  const program = new Command().exitOverride();
  registerPrCommand(program, deps);
  await program.parseAsync(["node", "cast", "pr", "shepherd", ...argv]).catch(() => {});
}

describe("cast pr shepherd --wake", () => {
  test("sends the choice and reports the pull request shepherded when the server took it", async () => {
    answer = shepherdAnswer({ wakes: "everything" });
    await cast("on", "12", "--repo", "codecast-sh/codecast", "--wake", "everything");
    const sent = bodies.find((b) => b.path === "/cli/pr/shepherd")!.body;
    expect(sent).toMatchObject({ action: "on", bind_session: "jx7mine", wakes: "everything" });
    expect(exitCode).toBeUndefined();
    expect(out.join("\n")).toContain("is shepherded by");
  });

  test("leaving the option out sends no choice, so what is set is kept", async () => {
    answer = shepherdAnswer({ wakes: "everything" });
    await cast("on", "12", "--repo", "codecast-sh/codecast");
    expect(bodies.find((b) => b.path === "/cli/pr/shepherd")!.body.wakes).toBeUndefined();
  });

  test("a choice saved on a paused trigger says that nothing wakes it, and how to resume", async () => {
    answer = shepherdAnswer({ wakes: "everything", trigger_status: "paused" });
    await cast("on", "12", "--repo", "codecast-sh/codecast", "--wake", "everything");
    expect(exitCode).toBeUndefined();
    expect(out.join("\n")).toContain("its trigger is paused, so nothing wakes it");
    out = [];
    answer = shepherdAnswer({ wakes: "everything", trigger_status: "scheduled" });
    await cast("on", "12", "--repo", "codecast-sh/codecast", "--wake", "everything");
    expect(out.join("\n")).not.toContain("paused");
  });

  test("a server that answers without the choice is not claimed to have taken it", async () => {
    answer = shepherdAnswer({});
    await cast("on", "12", "--repo", "codecast-sh/codecast", "--wake", "everything");
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("does not know --wake yet");
  });

  test("a server whose validators refuse the field says so in words", async () => {
    answer = () => new Response(JSON.stringify({ error: "ArgumentValidationError: Object contains extra field `wakes` that is not in the validator." }), { status: 200 });
    await cast("on", "12", "--repo", "codecast-sh/codecast", "--wake", "everything");
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("does not know --wake yet, so nothing was changed");
  });

  test("status shows what wakes it", async () => {
    answer = shepherdAnswer({ wakes: "everything", state: "ci_red" });
    await cast("status", "12", "--repo", "codecast-sh/codecast");
    expect(out.join("\n")).toContain("wakes on everything");
  });

  test("status of a shepherd whose trigger is paused says paused, not what it would wake on", async () => {
    answer = shepherdAnswer({ wakes: "everything", trigger_status: "paused" });
    await cast("status", "12", "--repo", "codecast-sh/codecast");
    expect(out.join("\n")).toContain("paused");
    expect(out.join("\n")).not.toContain("wakes on");
  });

  test("--wake goes with on only", async () => {
    answer = shepherdAnswer({});
    await cast("off", "12", "--repo", "codecast-sh/codecast", "--wake", "everything");
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("--wake goes with `on`");
    expect(bodies).toHaveLength(0);
  });

  test("an unknown choice is refused before any request", async () => {
    answer = shepherdAnswer({});
    await cast("on", "12", "--repo", "codecast-sh/codecast", "--wake", "always");
    expect(bodies).toHaveLength(0);
  });

  test("postShepherd turns another failure into one line and exit 1", async () => {
    answer = () => new Response(JSON.stringify({ error: "No session of yours matches \"x\"" }), { status: 200 });
    await postShepherd(deps, { action: "on" }).catch(() => {});
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("No session of yours matches");
  });
});
