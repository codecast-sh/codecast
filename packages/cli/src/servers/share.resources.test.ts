// `resources`: the machine's resource report goes to an extra server only while its stored share list names it,
// rebuilt through shareOut's resource allowlist, and the default server's report is untouched. The real router
// and daemon boot function run; only fetch is faked.

import { describe, expect, test } from "bun:test";
import { LAB, ME, serversHarness, WORK } from "../test-helpers/serversHarness.js";
import { shareResources } from "./shareOut.js";
import { writeServerStore } from "./store.js";

const h = serversHarness("share-resources-");
const HOME_DIR = ["", "home", "me", "big-files"].join("/");

const entry = (o: typeof WORK, share?: string[]) => ({ url: o.url, auth_token: o.token, token_origin: o.url, site_url: o.url, token_site: o.url, user_id: o.user, ...(share ? { share } : {}) });
const store = (work?: string[], lab?: string[]) => h.store({ servers: { work: entry(WORK, work), lab: entry(LAB, lab) } });

const snapshot = () => ({
  version: 1 as const, deviceId: "d1", platform: "linux", sample: { at: 1 } as any,
  processes: [{ pid: 1, ppid: 0, name: "node", kind: "agent" as const, cpu: 1, rss: 2, localData: { bytes: 99, files: 3, root: HOME_DIR } }],
  groups: [], omittedProcessCount: 0, collectionDurationMs: 1, limitations: [],
});
const reports = () => h.seen.filter((s) => s.path === "machineResources:report");
const origins = () => reports().map((s) => s.origin).sort();

describe("the resource report", () => {
  test("an extra server with no share field is shared resources, as it has been", async () => {
    const svc = h.boot(store());
    h.seen.length = 0;
    await svc.reportMachineResources(snapshot());
    expect(origins()).toEqual([LAB.url, ME.url, WORK.url]);
  });

  test("a server not shared resources gets no report at all, and the others do", async () => {
    const svc = h.boot(store(["profiles"], ["resources"]));
    h.seen.length = 0;
    await svc.reportMachineResources(snapshot());
    expect(origins()).toEqual([LAB.url, ME.url]);
    expect(h.seen.some((s) => s.origin === WORK.url)).toBe(false);
  });

  test("an empty list, and a list of names this build does not know, share nothing; the default server's report always goes", async () => {
    const svc = h.boot(store([], ["future-thing"]));
    h.seen.length = 0;
    await svc.reportMachineResources(snapshot());
    expect(origins()).toEqual([ME.url]);
  });

  test("removed from the stored list it stops with the next report, and added again it resumes, with no restart", async () => {
    const svc = h.boot(store(["resources"]));
    h.seen.length = 0;
    await svc.reportMachineResources(snapshot());
    expect(origins()).toContain(WORK.url);
    writeServerStore(store(["models"]), h.dir);
    h.seen.length = 0;
    await svc.reportMachineResources(snapshot());
    expect(origins()).not.toContain(WORK.url);
    writeServerStore(store(["models", "resources"]), h.dir);
    h.seen.length = 0;
    await svc.reportMachineResources(snapshot());
    expect(origins()).toContain(WORK.url);
  });

  test("an extra server's report leaves the folder of a process's big files on this machine; the default's is as it was", async () => {
    const svc = h.boot(store());
    await h.create(svc, "sess-w", "/w/a");
    h.seen.length = 0;
    const proc = (pid: number, sessionId?: string) => ({ ...snapshot().processes[0], pid, ...(sessionId ? { sessionId } : {}) });
    await svc.reportMachineResources({ ...snapshot(), processes: [proc(1, "sess-w"), proc(2)] });
    const byOrigin = new Map(reports().map((s) => [s.origin, s]));
    expect(byOrigin.get(WORK.url)!.args.snapshot.processes).toEqual([{ ...proc(1, "sess-w"), localData: { bytes: 99, files: 3, root: "" } }]);
    expect(byOrigin.get(WORK.url)!.text).not.toContain(HOME_DIR);
    expect(byOrigin.get(LAB.url)!.text).not.toContain(HOME_DIR);
    expect(byOrigin.get(ME.url)!.args.snapshot.processes.map((p: any) => p.localData.root)).toEqual([HOME_DIR]);
  });

  test("an extra server's report holds only the fields the route reads: an unknown key on the snapshot, the sample, a process and a waiting job is dropped, and the default's keeps it", async () => {
    const svc = h.boot(store());
    const conv = await h.create(svc, "sess-w", "/w/a");
    h.seen.length = 0;
    const base = snapshot();
    const proc = (pid: number, sessionId?: string) => ({ ...base.processes[0], pid, newProcessField: "p", ...(sessionId ? { sessionId } : {}) });
    await svc.reportMachineResources({
      ...base, newSnapshotField: "s", sample: { at: 1, memoryTotal: 4, newSampleField: "m" },
      processes: [proc(1, "sess-w"), proc(2)],
      waitingJobs: [{ kind: "typecheck", project: "cli", conversationId: conv, at: 3, newJobField: "j" }],
    } as any);
    const byOrigin = new Map(reports().map((s) => [s.origin, s.args.snapshot]));
    const extra = byOrigin.get(WORK.url);
    expect(extra.newSnapshotField).toBeUndefined();
    expect(extra.sample).toEqual({ at: 1, memoryTotal: 4 });
    expect(extra.processes).toHaveLength(1);
    expect(extra.processes[0].newProcessField).toBeUndefined();
    expect(extra.waitingJobs).toEqual([{ kind: "typecheck", project: "cli", conversationId: conv, at: 3 }]);
    const def = byOrigin.get(ME.url);
    expect(def.newSnapshotField).toBe("s");
    expect(def.sample.newSampleField).toBe("m");
    expect(def.processes.map((p: any) => p.newProcessField)).toEqual(["p"]);
  });
});

describe("shareResources", () => {
  test("rebuilds the report field by field: every named field is kept, an unknown key on any level is dropped, and localData.root goes out empty", () => {
    const full = {
      version: 1 as const, deviceId: "d1", platform: "linux", omittedProcessCount: 2, collectionDurationMs: 5, processesAt: 9, limitations: ["a note", 4 as unknown as string],
      sample: { at: 1, cpuPercent: 2, memoryTotal: 3, memoryAvailable: 2, memoryAvailableIsEstimate: false, compressedBytes: 1, swapUsedBytes: 1, pressure: "normal" as const, load1: 1, logicalCpus: 4, processCount: 1, threadCount: 2, diskReadBytesPerSecond: 1, diskWriteBytesPerSecond: 2, networkReceivedBytesPerSecond: 3, networkSentBytesPerSecond: 4, governor: "calm" as const, extraSample: 1 },
      processes: [{ pid: 1, ppid: 0, startedAt: 7, name: "node", kind: "agent" as const, cpu: 1, rss: 2, sessionId: "s", sharedSessionIds: ["s", "t"], detached: "tmux" as const, background: true as const, localData: { bytes: 5, files: 1, root: HOME_DIR, extraData: 1 }, extraProcess: "x" }],
      groups: [{ kind: "agent" as const, cpu: 1, rss: 2, processCount: 1, extraGroup: "g" }],
      waitingJobs: [{ kind: "typecheck" as const, project: "cli", conversationId: "c", at: 3, extraJob: "j" }],
      extraSnapshot: "z",
    };
    const out = shareResources(full as any) as any;
    expect(out).toEqual({
      version: 1, deviceId: "d1", platform: "linux", omittedProcessCount: 2, collectionDurationMs: 5, processesAt: 9, limitations: ["a note"],
      sample: (({ extraSample: _drop, ...kept }) => kept)(full.sample),
      processes: [{ pid: 1, ppid: 0, startedAt: 7, name: "node", kind: "agent", cpu: 1, rss: 2, sessionId: "s", sharedSessionIds: ["s", "t"], detached: "tmux", background: true, localData: { bytes: 5, files: 1, root: "" } }],
      groups: [{ kind: "agent", cpu: 1, rss: 2, processCount: 1 }],
      waitingJobs: [{ kind: "typecheck", project: "cli", conversationId: "c", at: 3 }],
    });
    expect(Object.keys(out.sample)).not.toContain("extraSample");
    expect(JSON.stringify(out)).not.toContain(HOME_DIR);
    expect(JSON.stringify(out)).not.toMatch(/extra/);
  });
});
