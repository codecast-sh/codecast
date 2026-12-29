import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { adoptConversationForResume, describeResumeOwnership, resumeHere, type ResumeServer } from "./resumeOwnership.js";
import { deviceId } from "./remote/device.js";
import { functionBlock } from "./test-helpers/sourceRegion.js";
import { QUEUED_RESUME_REFUSAL } from "@codecast/shared/contracts";

const HERE = "c5900012aaaaaaaa";
const LAPTOP = "4e2cfe0d258fb56c";

function deps(owner: string | null | Error, moveError?: Error) {
  const moves: string[] = [];
  return {
    moves,
    deps: {
      thisDeviceId: HERE,
      getOwnerDeviceId: async () => {
        if (owner instanceof Error) throw owner;
        return owner;
      },
      moveHere: async (path: string) => {
        if (moveError) throw moveError;
        moves.push(path);
      },
    },
  };
}

describe("adoptConversationForResume", () => {
  it("refuses a session still waiting in the work queue, from the owner lookup or the server's move", async () => {
    const looked = deps(new Error(QUEUED_RESUME_REFUSAL));
    const fromLookup = await adoptConversationForResume(looked.deps, "/p");
    expect(fromLookup).toEqual({ kind: "queued" });
    expect(looked.moves).toEqual([]);
    const moved = deps(LAPTOP, new Error(`[CONVEX M(devices:moveSessionToDevice)] Uncaught Error: ${QUEUED_RESUME_REFUSAL}`));
    expect(await adoptConversationForResume(moved.deps, "/p")).toEqual({ kind: "queued" });
    expect(describeResumeOwnership(fromLookup, "jx7a66w")).toBe(QUEUED_RESUME_REFUSAL);
  });

  it("starts nothing here for a session the server keeps on its machine", async () => {
    const why = "This session can't move: Linux box is kept for its records, so its sessions stay there until that ends";
    const d = deps(LAPTOP, new Error(`[Request ID: abc] Server Error\nUncaught Error: ${why}\n    at handler (devices.ts:1:1)`));
    const result = await adoptConversationForResume(d.deps, "/p");
    expect(result).toEqual({ kind: "held", why });
    expect(describeResumeOwnership(result, "jx7a66w")).toBe(`${why}. Nothing was started here.`);
  });

  it("moves a session another machine owns onto this one, at the launch path", async () => {
    const d = deps(LAPTOP);
    const result = await adoptConversationForResume(d.deps, "/Users/a/.claude");
    expect(result).toEqual({ kind: "adopted", from: LAPTOP });
    expect(d.moves).toEqual(["/Users/a/.claude"]);
    expect(describeResumeOwnership(result, "jx7a66w")).toContain("messages sent from codecast now come here");
  });

  it("leaves a session this machine already owns alone", async () => {
    const d = deps(HERE);
    const result = await adoptConversationForResume(d.deps, "/p");
    expect(result).toEqual({ kind: "already_here" });
    expect(d.moves).toEqual([]);
    expect(describeResumeOwnership(result, "jx7a66w")).toBeNull();
  });

  it("claims an unowned session without announcing a move", async () => {
    const d = deps(null);
    const result = await adoptConversationForResume(d.deps, "/p");
    expect(result).toEqual({ kind: "adopted", from: null });
    expect(d.moves).toEqual(["/p"]);
    expect(describeResumeOwnership(result, "jx7a66w")).toBeNull();
  });

  it("reports a refused move with the server's reason and the way to move it by hand", async () => {
    const d = deps(LAPTOP, new Error("[Request ID: abc] Server Error\nUncaught Error: not your conversation\n    at handler (devices.ts:1:1)"));
    const result = await adoptConversationForResume(d.deps, "/p");
    expect(result).toEqual({ kind: "failed", error: "not your conversation" });
    const line = describeResumeOwnership(result, "jx7a66w")!;
    expect(line).toContain("not your conversation");
    expect(line).toContain("cast pull jx7a66w");
  });

  it("does not move when the owner lookup fails", async () => {
    const d = deps(new Error("fetch failed"));
    const result = await adoptConversationForResume(d.deps, "/p");
    expect(result).toEqual({ kind: "failed", error: "fetch failed" });
    expect(d.moves).toEqual([]);
  });
});

describe("resumeHere", () => {
  const WHY = "Linux box is kept for its records, so its sessions stay there until that ends";
  /** One resume whose preparation writes a transcript and a mapping, as a machine without its own copy does. */
  async function resume(server: Partial<ResumeServer> | Error) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-here-"));
    const did: string[] = [];
    const said: string[] = [];
    const spies = [
      spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never),
      spyOn(console, "error").mockImplementation((line: string) => { said.push(line); }),
      spyOn(console, "log").mockImplementation((line: string) => { said.push(line); }),
    ];
    try {
      const outcome = await resumeHere("conv", dir, async () => {
        did.push("prepare");
        fs.writeFileSync(path.join(dir, "s1.jsonl"), "{}");
        fs.writeFileSync(path.join(dir, "conversations.json"), "{}");
        return "s1";
      }, async () => {
        if (server instanceof Error) throw server;
        return { refusal: async () => null, getOwnerDeviceId: async () => LAPTOP, moveHere: async () => { did.push("move"); }, ...server };
      }).catch((err: Error) => err.message);
      return { outcome, did, said: said.join("\n"), files: fs.readdirSync(dir).sort() };
    } finally {
      for (const s of spies) s.mockRestore();
      fs.rmSync(dir, { recursive: true });
    }
  }

  it("writes no transcript and no mapping for a session the server keeps where it is, or in the work queue", async () => {
    expect(await resume({ refusal: async () => WHY })).toEqual({ outcome: "exit 1", did: [], files: [], said: `This session can't move: ${WHY}. Nothing was started here.` });
    expect(await resume({ getOwnerDeviceId: async () => { throw new Error(QUEUED_RESUME_REFUSAL); } })).toEqual({ outcome: "exit 1", did: [], files: [], said: QUEUED_RESUME_REFUSAL });
  });

  it("still starts nothing when the machine is held while the transcript is written", async () => {
    const r = await resume({ moveHere: async () => { throw new Error(`This session can't move: ${WHY}`); } });
    expect(r).toMatchObject({ outcome: "exit 1", did: ["prepare"], said: expect.stringContaining("Nothing was started here") });
  });

  it("starts nothing for another account's session whose machine is held while the transcript is written, and else goes on", async () => {
    const notYours = async () => { throw new Error("not your conversation"); };
    let asked = 0;
    expect(await resume({ refusal: async () => (asked++ ? WHY : null), moveHere: notYours })).toMatchObject({ outcome: "exit 1", did: ["prepare"], said: `This session can't move: ${WHY}. Nothing was started here.` });
    expect(await resume({ moveHere: notYours })).toMatchObject({ outcome: "s1", did: ["prepare"], said: expect.stringContaining("not your conversation") });
  });

  it("without the server's word on a session that may be elsewhere, writes and starts nothing", async () => {
    const down = async () => { throw new Error("fetch failed"); };
    const nothing = { outcome: "exit 1", did: [], files: [], said: expect.stringContaining("(fetch failed), so nothing was started here") };
    expect(await resume({ refusal: down })).toEqual(nothing);
    expect(await resume({ refusal: down, getOwnerDeviceId: down })).toEqual(nothing);
    expect(await resume(new Error("fetch failed"))).toEqual(nothing);
    // One that is on this machine moves nowhere, so there is nothing to ask.
    expect(await resume({ refusal: down, getOwnerDeviceId: async () => deviceId() })).toMatchObject({ outcome: "s1", did: ["prepare"] });
  });

  it("prepares, then takes the session over", async () => {
    expect(await resume({})).toMatchObject({ outcome: "s1", did: ["prepare", "move"], files: ["conversations.json", "s1.jsonl"] });
  });

  it("a foreground resume writes its transcript and mapping only as that preparation", () => {
    const launch = functionBlock(fs.readFileSync(path.join(import.meta.dir, "index.ts"), "utf8"), "launchSession").text;
    const from = launch.indexOf("const prepare = async () => {"), to = launch.indexOf("resumeHere(reconCtx.conversationId, projectPath, prepare)");
    expect(from).toBeGreaterThan(0);
    for (const writer of ["foregroundClaudeProfile(", "placeTranscriptOrProblem(", "ensureLocalSession("]) {
      expect(launch.split(writer)).toHaveLength(2);
      expect(launch.indexOf(writer)).toBeGreaterThan(from);
      expect(launch.indexOf(writer)).toBeLessThan(to);
    }
  });
});
