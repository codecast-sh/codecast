// `resources`: the machine's resource report goes to an extra server only while its stored share list names it,
// rebuilt through shareOut's resource allowlist, and the default server's report is untouched. The real router
// and daemon boot function run; only fetch is faked.

import { describe, expect, test } from "bun:test";
import { LAB, ME, serversHarness, WORK } from "../test-helpers/serversHarness.js";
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
});
