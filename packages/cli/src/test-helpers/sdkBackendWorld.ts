// What the SDK backend's test files share: a backend over a fake world, with real host processes running the real SDK
// against the replaying fake claude (claudeSdk/testing/fakeClaude.ts). They are three files (backend, backend.openQuestion and
// backend.lateAnswer) so that CI can run them side by side: in one file they took 218s, longer than any whole shard.

import { afterEach } from "bun:test";
import * as path from "node:path";
import { ClaudeSdkBackend, type ClaudeSdkBackendDeps } from "../claudeSdk/backend.js";
import { clearPromptHolds } from "../pendingPromptHold.js";
import type { SdkActivity, SdkPermissionAnswer, SdkPermissionRequest } from "../claudeSdk/protocol.js";
import { fakeWorld, until, type FakeWorld } from "../claudeSdk/testing/harness.js";

export const castArgv = [process.execPath, path.join(import.meta.dir, "..", "main.ts")];
export const worlds: FakeWorld[] = [];
export const backends: ClaudeSdkBackend[] = [];
/** Stops every backend and removes every world a test made. Call it once at the top of the file. */
export const useBackends = () => afterEach(async () => {
  clearPromptHolds();
  for (const b of backends.splice(0)) for (const c of b.conversations()) await b.stop(c, { forget: true });
  for (const w of worlds.splice(0)) w.cleanup();
});

// `answer` returning null is a person who has not answered yet: the card stays open.
export function makeBackend(world: FakeWorld, answer: (r: SdkPermissionRequest) => SdkPermissionAnswer | null = () => null, over: Partial<ClaudeSdkBackendDeps> = {}, castArgvOverride?: string[], startTimeoutMs?: number, attachTimeoutMs?: number) {
  const activity: SdkActivity[] = [];
  const permissions: SdkPermissionRequest[] = [];
  const stopped: string[] = [];
  const cards: string[] = [];
  const closed: string[] = [];
  const deps: ClaudeSdkBackendDeps = {
    log: (l) => { if (process.env.DEBUG_SDK) console.log(`[dbg] ${l}`); },
    castArgv: () => castArgvOverride ?? castArgv,
    shellPrefix: () => "",
    activity: (_c, _s, a) => activity.push(a),
    permission: async (_c, _s, request, _settled, opened) => {
      permissions.push(request);
      if (!request.cardId) {
        opened(`card-${permissions.length}`);
        cards.push(`card-${permissions.length}`);
      }
      const a = answer(request);
      return a ?? new Promise<SdkPermissionAnswer | null>(() => {});
    },
    turnError: () => {},
    questionClosed: (c) => closed.push(c),
    stopped: (_c, _s, why) => stopped.push(why),
    tooOld: () => {},
    sessionChanged: () => {},
    resumed: () => {},
    transcriptHas: async () => false,
    mayResume: async () => true,
    resumeAccount: async (_c, saved) => ({ account: saved }),
    resumeModelEffort: () => ({ model: [], effort: [] }),
    resumeCwd: async (_c, _s, cwd) => ({ cwd }),
    transcriptExists: () => true,
    placeTranscript: async () => {},
  };
  Object.assign(deps, over);
  const backend = new ClaudeSdkBackend(deps, world.hostDir, { noLaunchd: true, startTimeoutMs: startTimeoutMs ?? (castArgvOverride ? 3_000 : 240_000), ...(attachTimeoutMs ? { attachTimeoutMs } : {}), initTimeoutMs: world.dir.includes("hang") ? 5_000 : 240_000 });
  backends.push(backend);
  return { backend, activity, permissions, stopped, cards, closed };
}

export const T = 600_000;

// A session whose agent has asked the person something and is waiting on it.
export async function askedQuestion() {
  const world = fakeWorld(["ask"]);
  worlds.push(world);
  const b = makeBackend(world);
  await b.backend.start("conv1", world.spec());
  await b.backend.deliver("conv1", "m1", "ask me");
  await until(() => b.activity.some((a) => a.status === "permission_blocked" && a.message === "AskUserQuestion"), 240_000, "question");
  const open = async () => (await b.backend.ensure("conv1"))!.state!.pending.map((p) => p.toolName);
  // The message after the question reaches Claude (its second user line). A turn it starts has no recording to finish, so the test stops the host itself.
  const reached = () => until(() => world.fakeLog().filter((l) => l.startsWith("user ")).length >= 2, 240_000, "the message at Claude");
  const finish = async () => { await reached(); await b.backend.stop("conv1", { forget: true }); };
  return { ...b, open, finish };
}
