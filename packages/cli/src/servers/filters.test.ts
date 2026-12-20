// What one server may see of this machine: the resource snapshot, the answers
// joined back, folder lists, and the sync backlog counted per server.

import { describe, expect, test } from "bun:test";
import type { MachineResourceSnapshot, ResourceProcess } from "@codecast/shared/contracts";
import { RetryQueue } from "../retryQueue.js";
import { filterResourceSnapshot, foldersOf, mergeResourceAnswers } from "./filters.js";

const owner = (id: string) => (id.startsWith("w-") ? "work" : "default");
const proc = (pid: number, sessionId: string | undefined, over: Partial<ResourceProcess> = {}): ResourceProcess => ({ pid, ppid: 1, name: `p${pid}`, kind: "agent", cpu: 10, rss: 100, ...(sessionId ? { sessionId } : {}), ...over });
const snapshot = (): MachineResourceSnapshot => ({
  processes: [proc(1, "w-1"), proc(2, "d-1"), proc(3, undefined), proc(4, "d-2", { sharedSessionIds: ["d-2", "w-1"] })],
  groups: [],
  omittedProcessCount: 7,
  waitingJobs: [{ kind: "typecheck", project: "cli", conversationId: "w-conv", at: 1 }, { kind: "typecheck", project: "web", at: 2 }],
} as unknown as MachineResourceSnapshot);

describe("the resource snapshot", () => {
  test("a server sees its own sessions' processes and the machine's unattributed ones only on the default", () => {
    const work = filterResourceSnapshot(snapshot(), owner, "work");
    expect(work.processes.map((p) => p.pid)).toEqual([1]);
    const def = filterResourceSnapshot(snapshot(), owner, "default");
    expect(def.processes.map((p) => p.pid)).toEqual([2, 3, 4]);
  });

  test("groups are counted again from what the server may see, and a shared process names only that server's sessions", () => {
    const def = filterResourceSnapshot(snapshot(), owner, "default");
    expect(def.groups).toEqual([{ kind: "agent", cpu: 30, rss: 300, processCount: 3 }]);
    expect(def.processes.find((p) => p.pid === 4)!.sharedSessionIds).toEqual(["d-2"]);
    const work = filterResourceSnapshot(snapshot(), owner, "work");
    expect(JSON.stringify(work)).not.toContain("d-");
  });

  test("the omitted count and the waiting asks stay with the server whose they are", () => {
    const work = filterResourceSnapshot(snapshot(), owner, "work");
    expect(work.omittedProcessCount).toBe(0);
    expect(work.waitingJobs).toEqual([{ kind: "typecheck", project: "cli", conversationId: "w-conv", at: 1 }]);
    const def = filterResourceSnapshot(snapshot(), owner, "default");
    expect(def.omittedProcessCount).toBe(7);
    expect(def.waitingJobs).toEqual([{ kind: "typecheck", project: "web", at: 2 }]);
  });
});

describe("the answers of several servers", () => {
  const ans = (server: string, answer: any, held = false) => ({ server, held, answer });
  const ownerOfIds = (id: string) => (id.startsWith("w-") ? "work" : id.startsWith("l-") ? "lab" : "default");

  test("no answer at all is no answer", () => {
    expect(mergeResourceAnswers([ans("default", undefined), ans("work", undefined)], owner)).toBeUndefined();
  });

  test("each server's lists and ranks keep the sessions it owns, and only the default's park request stands", () => {
    const merged = mergeResourceAnswers([
      ans("default", { accepted: false, background_sessions: ["d-1", "w-1"], ranks: { "d-1": 1, "l-1": 9 }, idle_park_requested_at: 5 }),
      ans("work", { accepted: true, background_sessions: ["w-1", "d-1"], unattended_sessions: ["w-2", "l-1"], ranks: { "w-1": 2, "d-1": 8 }, idle_park_requested_at: 99 }),
    ], ownerOfIds)!;
    expect(merged.accepted).toBe(true);
    expect(merged.background_sessions).toEqual(["d-1", "w-1"]);
    expect(merged.unattended_sessions).toEqual(["w-2"]);
    expect(merged.ranks).toEqual({ "d-1": 1, "w-1": 2 });
    expect(merged.idle_park_requested_at).toBe(5);
  });

  test("a held server's answer keeps accepted and nothing more", () => {
    const merged = mergeResourceAnswers([
      ans("default", { accepted: false }),
      ans("work", { accepted: true, background_sessions: ["w-1"], unattended_sessions: ["w-1"], ranks: { "w-1": 1 }, idle_park_requested_at: 99 }, true),
    ], ownerOfIds)!;
    expect(merged).toEqual({ accepted: true });
  });
});

test("foldersOf keeps the items whose folder the server owns", () => {
  const items = [{ root: "/w/a" }, { root: "/x" }, { root: undefined as unknown as string }];
  expect(foldersOf(items, (i) => i.root, (f) => (f.startsWith("/w") ? "work" : "default"), "work")).toEqual([{ root: "/w/a" }]);
});

describe("the sync backlog counted per server", () => {
  test("a server's counts include its own conversations and stalled files only", () => {
    const queue = new RetryQueue({ initialDelayMs: 50, maxDelayMs: 400, maxAttempts: 3, onLog: () => {} });
    try {
      queue.add("addMessages", { conversationId: "w-a", messages: [{ messageUuid: "1" }, { messageUuid: "2" }] });
      queue.add("addMessages", { conversationId: "d-a", messages: [{ messageUuid: "3" }] });
      queue.add("createConversation", { sessionId: "w-s", conversationId: "w-c" });
      const stalled = [{ conversationId: "w-z", sessionId: "w-sz", pendingSince: Date.now() - 1000 }, { conversationId: "d-z", sessionId: "d-sz", pendingSince: Date.now() - 1000 }];
      const mine = (server: string) => (id: string) => owner(id) === server;
      const all = queue.getHealth(stalled);
      const work = queue.getHealth(stalled, mine("work"));
      const def = queue.getHealth(stalled, mine("default"));
      expect(all.messages).toBe(3);
      expect(work.messages).toBe(2);
      expect(def.messages).toBe(1);
      expect(work.conversations + def.conversations).toBe(all.conversations);
      expect(work.ops + def.ops).toBe(all.ops);
    } finally {
      queue.stop();
    }
  });
});
