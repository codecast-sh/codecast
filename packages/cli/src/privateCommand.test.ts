import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import { checkedRef, formatPrivateCheck, isPrivate, readPrivateSessions, registerPrivateCommand, type PrivateCheck } from "./privateCommand.js";

const row = (n: number) => ({ conversation_id: `c${n}`, session_id: `s${n}`, title: `Title ${n}`, updated_at: n, message_count: 1 });

/** A server holding `rows`, `size` to a page. */
function server(rows: ReturnType<typeof row>[], size = 100) {
  const asked: any[] = [];
  return {
    asked,
    query: async (name: string, args: any) => {
      asked.push({ name, ...args });
      const from = Number(args.cursor ?? 0);
      return { sessions: rows.slice(from, from + size), cursor: String(from + size), done: from + size >= rows.length };
    },
  };
}

describe("cast private --list", () => {
  test("reads every page and sorts the whole by latest activity", async () => {
    const s = server(Array.from({ length: 2_000 }, (_, i) => row(i)));
    const list = await readPrivateSessions(s, "tok");
    expect(list.map((r) => r.updated_at)).toEqual(Array.from({ length: 2_000 }, (_, i) => 1_999 - i));
    expect(s.asked).toHaveLength(20);
    expect(s.asked[0]).toEqual({ name: "privateSessions:page", api_token: "tok", cursor: null });
  });

  test("a page that fails or repeats fails the list, never shortens it", async () => {
    const s = server(Array.from({ length: 300 }, (_, i) => row(i)));
    const failing = { query: async (name: string, args: any) => { if (args.cursor === "200") throw new Error("offline"); return s.query(name, args); } };
    await expect(readPrivateSessions(failing, "tok")).rejects.toThrow("offline");
    const stuck = { query: async () => ({ sessions: [row(1)], cursor: "same", done: false }) };
    await expect(readPrivateSessions(stuck, "tok")).rejects.toThrow("not complete");
  });
});

const checked = (over: Partial<PrivateCheck> = {}): PrivateCheck =>
  ({ ref: "jx7mine", session_id: "uuid", title: "Pay review", marked: true, team: "none", link: false, message_links: 0, people: 0, ...over });

describe("cast private --check", () => {
  test("is private only when marked, unseen by the team and without a share link", () => {
    expect(formatPrivateCheck(checked())).toEqual(["Private: jx7mine  Pay review"]);
    expect(formatPrivateCheck(checked({ people: 1 }))).toEqual(["Private: jx7mine  Pay review", "  1 other person was let in by name"]);
    for (const over of [{ team: "content" }, { team: "summary" }, { link: true }, { message_links: 1 }, { marked: false }] as Partial<PrivateCheck>[]) {
      expect(isPrivate(checked(over))).toBe(false);
      expect(formatPrivateCheck(checked(over))).toHaveLength(2);
      expect(formatPrivateCheck(checked(over))[0]).toBe("Not private: jx7mine  Pay review");
    }
    expect(formatPrivateCheck(checked({ message_links: 2 }))[1]).toBe("  anyone with one of its 2 message links can read those messages");
  });

  test("names the session given either way, else the current one", () => {
    expect(checkedRef("jx7a", undefined, () => "me")).toBe("jx7a");
    expect(checkedRef(true, "jx7b", () => "me")).toBe("jx7b");
    expect(checkedRef(true, undefined, () => "me")).toBe("me");
    expect(checkedRef(true, undefined, () => undefined)).toBeUndefined();
  });
});

describe("the command against a server", () => {
  let http: ReturnType<typeof Bun.serve>;
  let answer: (path: string, args: any) => unknown;
  let calls: string[];
  let out: string[];
  let spies: { mockRestore: () => void }[];

  beforeEach(() => {
    calls = [];
    out = [];
    http = Bun.serve({ port: 0, fetch: async (req) => {
      const { path, args } = await req.json() as any;
      calls.push(path);
      try { return Response.json({ status: "success", value: answer(path, args[0] ?? args), logLines: [] }); }
      catch (err) { return Response.json({ status: "error", errorMessage: `[Request ID: 1] Server Error\nUncaught ConvexError: ${(err as Error).message}\n    at handler`, logLines: [] }); }
    } });
    const say = (line = "") => { out.push(String(line)); };
    spies = [
      spyOn(console, "log").mockImplementation(say),
      spyOn(console, "error").mockImplementation(say),
      spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); }),
    ];
  });
  afterEach(() => { for (const s of spies) s.mockRestore(); http.stop(true); process.exitCode = 0; });

  const run = async (...argv: string[]) => {
    const program = new Command();
    registerPrivateCommand(program, { readConfig: () => ({ convex_url: `http://127.0.0.1:${http.port}`, auth_token: "tok" }), flow: { callingSession: () => "current" }, detectCurrentSessionId: () => "a guess" } as any);
    process.exitCode = 0;
    try { await program.parseAsync(["node", "cast", "private", ...argv]); }
    catch (err) { return Number(/^exit (\d)$/.exec((err as Error).message)?.[1] ?? NaN); }
    return Number(process.exitCode);
  };

  test("--check exits 0 for private, 1 for not, 2 for no answer, and reads no list", async () => {
    answer = (_path, args) => checked({ title: args.session });
    expect(await run("--check")).toBe(0);
    expect(out).toEqual(["Private: jx7mine  current"]);
    answer = () => checked({ team: "content" });
    expect(await run("jx7a", "--check")).toBe(1);
    answer = () => null;
    expect(await run("--check", "jx7a")).toBe(2);
    answer = () => ({ ambiguous: "jx7a names 2 of your sessions" });
    expect(await run("--check", "jx7a")).toBe(2);
    expect(out.at(-1)).toBe("Could not tell: jx7a names 2 of your sessions");
    answer = () => { throw new Error("no room"); };
    expect(await run("--check", "jx7a")).toBe(2);
    expect(out.at(-1)).toBe("Could not check the session: no room");
    expect(new Set(calls)).toEqual(new Set(["privateSessions:check"]));
  });

  test("--check with another option changes nothing", async () => {
    answer = () => null;
    for (const argv of [["--check", "jx7a", "--remove"], ["--check", "--list"], ["jx7a", "--check", "jx7b"]]) expect(await run(...argv)).toBe(2);
    expect(calls).toEqual([]);
  });

  test("--list prints the count, and a refusal prints no session and exits 1", async () => {
    answer = () => ({ sessions: [row(1), row(2)], cursor: "", done: true });
    expect(await run("--list")).toBe(0);
    expect(out[0]).toBe("\nPrivate conversations (2):\n");
    out = [];
    answer = (_path, args) => { if (args.cursor) throw new Error("no room"); return { sessions: [row(1)], cursor: "next", done: false }; };
    expect(await run("--list")).toBe(1);
    expect(out).toEqual(["Failed to list private conversations: no room"]);
  });

  test("marking and unmarking name the session", async () => {
    const sent: any[] = [];
    answer = (path, args) => { sent.push({ path, ...args }); return null; };
    expect(await run("jx7a")).toBe(0);
    expect(await run("jx7a", "--remove")).toBe(0);
    expect(sent).toEqual([true, false].map((is_private) => ({ path: "conversations:setPrivacyBySessionId", session_id: "jx7a", is_private, api_token: "tok" })));
  });
});
