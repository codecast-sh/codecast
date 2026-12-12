// A tapped push reads its conversation's new rows over HTTPS even when the
// phone holds none of them in memory yet (a cold launch, or a conversation not
// opened since launch), and a tap that lands before sign-in runs once the
// token arrives.
// Run: bun test lib/foregroundResume.test.ts
import { beforeAll, beforeEach, expect, mock, test } from "bun:test";

(globalThis as any).__DEV__ = false;
const CONV = "jx78ys86034d537jbzys8ygp498gxy46";

type Row = { timestamp: number };
const state = {
  messages: {} as Record<string, Row[]>,
  clientStateInitialized: true,
};
const disk: Record<string, Row[]> = {};
const reads: Array<{ convId: string; after: number }> = [];
type NativeCall =
  | { method: "writeState"; url: string }
  | { method: "setToken"; token: string | null };
const nativeCalls: NativeCall[] = [];
let convexUrl = "https://server-b.test";
let writeStateResult = true;
let writeStateError: Error | null = null;

mock.module("react-native", () => ({
  AppState: { addEventListener: () => ({ remove() {} }) },
  Platform: { OS: "ios" },
}));
mock.module("convex/browser", () => ({
  ConvexHttpClient: class {
    setAuth() {}
  },
}));
mock.module("@/lib/convex", () => ({
  convex: {},
  get CONVEX_URL() {
    return convexUrl;
  },
}));
mock.module("@/lib/socketStats", () => ({ socketStats: { lastConnectAt: 0 } }));
mock.module("@/modules/codecast-push-prefetch", () => ({
  pushPrefetchNative: {
    setToken(token: string | null) {
      nativeCalls.push({ method: "setToken", token });
    },
    writeState(json: string) {
      nativeCalls.push({ method: "writeState", url: JSON.parse(json).url });
      if (writeStateError) throw writeStateError;
      return writeStateResult;
    },
    takeAll: () => [] as string[],
  },
}));
mock.module("@codecast/web/hooks/inboxWarm", () => ({
  readForward: async (_http: unknown, convId: string, after: number) => {
    reads.push({ convId, after });
    return 1;
  },
}));
mock.module("@codecast/web/store/inboxStore", () => ({
  isConvexId: (id: string) => /^[a-z0-9]{32}$/.test(id),
  ensureHydrated: async (convId: string) => {
    if (!state.messages[convId]?.length && disk[convId]) state.messages[convId] = disk[convId];
    return true;
  },
  useInboxStore: {
    getState: () => state,
    subscribe: () => () => {},
  },
}));

let mod: typeof import("./foregroundResume");

beforeAll(async () => {
  mod = await import("./foregroundResume");
});

beforeEach(() => {
  state.messages = {};
  for (const k of Object.keys(disk)) delete disk[k];
  reads.length = 0;
  convexUrl = "https://server-b.test";
  writeStateResult = true;
  writeStateError = null;
  mod.setCatchUpToken(null);
  nativeCalls.length = 0;
});

test("sign-in writes the current backend state before sharing a new token", () => {
  convexUrl = "https://server-a.test";
  mod.setCatchUpToken("server-a-token");
  nativeCalls.length = 0;

  convexUrl = "https://server-b.test";
  mod.setCatchUpToken("server-b-token");

  expect(nativeCalls).toEqual([
    { method: "writeState", url: "https://server-b.test" },
    { method: "setToken", token: "server-b-token" },
  ]);
});

test("sign-in clears the shared token when writing backend state returns false", () => {
  mod.setCatchUpToken("server-a-token");
  nativeCalls.length = 0;
  writeStateResult = false;

  mod.setCatchUpToken("server-b-token");

  expect(nativeCalls).toEqual([
    { method: "writeState", url: "https://server-b.test" },
    { method: "setToken", token: null },
  ]);
});

test("sign-in clears the shared token when writing backend state throws", () => {
  mod.setCatchUpToken("server-a-token");
  nativeCalls.length = 0;
  writeStateError = new Error("native write failed");

  mod.setCatchUpToken("server-b-token");

  expect(nativeCalls).toEqual([
    { method: "writeState", url: "https://server-b.test" },
    { method: "setToken", token: null },
  ]);
});

test("a push about a conversation held only on disk reads forward from the saved newest row", async () => {
  disk[CONV] = [{ timestamp: 100 }, { timestamp: 200 }];
  mod.setCatchUpToken("token");
  await mod.catchUpConversation(CONV);
  expect(reads).toEqual([{ convId: CONV, after: 200 }]);
});

test("a push tapped before sign-in reads its rows once the token arrives", async () => {
  disk[CONV] = [{ timestamp: 300 }];
  await mod.catchUpConversation(CONV);
  expect(reads).toEqual([]);
  mod.setCatchUpToken("token");
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  expect(reads).toEqual([{ convId: CONV, after: 300 }]);
});

test("a conversation this phone never loaded is left to the screen's cold open", async () => {
  mod.setCatchUpToken("token");
  await mod.catchUpConversation(CONV);
  expect(reads).toEqual([]);
});
