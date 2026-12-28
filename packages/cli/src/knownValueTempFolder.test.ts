import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { KnownValueStore, redactKnownValues, setKnownValuesForTest } from "./knownValueRedaction.js";

// A session whose folder is a temp folder, or a folder with very many entries: its listing is never made on the loop.
// Its usual .env names are looked at directly, so the first message is covered for them; an unusual name arrives with
// the background pass. All contents are invented.

const savedTmp = process.env.TMPDIR;
const made: string[] = [];
afterEach(() => {
  setKnownValuesForTest(null);
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kv-temp-")));
  made.push(home);
  const folder = (name: string, files: Record<string, string> = {}) => {
    const d = path.join(home, name);
    fs.mkdirSync(d, { recursive: true });
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(d, f), text);
    return d;
  };
  return { home, configDir: path.join(home, ".codecast"), folder };
}
const listedOnLoop = (read: ReturnType<typeof spyOn>, dir: string) => read.mock.calls.filter(([p]: [unknown]) => p === dir).length;

describe("a session in a temp folder", () => {
  test("the folder is never listed on the loop, and .env and .env.local there are redacted in the first message", () => {
    const { home, configDir, folder } = setup();
    const temp = folder("T", { ".env": "TEMP_PASSWORD=tempPwFirst-102938\n", ".env.local": "LOCAL_PASSWORD=tempPwLocal-564738\n" });
    process.env.TMPDIR = temp;
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const read = spyOn(fs, "readdirSync");
    try {
      store.trackCwd(temp);
      store.rebuild();
      expect(listedOnLoop(read, temp)).toBe(0);
      expect(redactKnownValues("tempPwFirst-102938 tempPwLocal-564738")).toBe("[redacted:known:TEMP_PASSWORD] [redacted:known:LOCAL_PASSWORD]");
    } finally {
      read.mockRestore();
      store.stop();
    }
  });

  test("an unusual name there is redacted after the background pass", async () => {
    const { home, configDir, folder } = setup();
    const temp = folder("T", { ".env.invented": "ODD_PASSWORD=tempPwOdd-918273\n" });
    process.env.TMPDIR = temp;
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    try {
      store.trackCwd(temp);
      store.rebuild();
      expect(redactKnownValues("tempPwOdd-918273")).toBe("tempPwOdd-918273");
      await store.refreshDirs();
      store.rebuild();
      expect(redactKnownValues("tempPwOdd-918273")).toBe("[redacted:known:ODD_PASSWORD]");
    } finally {
      store.stop();
    }
  });

  test("a file found by a listing stays between two listings, also when the next pass cannot list the folder", async () => {
    const { home, configDir, folder } = setup();
    const temp = folder("T", { ".env.invented": "ODD_PASSWORD=tempPwKept-445566\n" });
    process.env.TMPDIR = temp;
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    try {
      store.trackCwd(temp);
      await store.refreshDirs();
      const read = spyOn(fs.promises, "readdir").mockRejectedValue(Object.assign(new Error("interrupted"), { code: "EINTR" }));
      await store.refreshDirs();
      read.mockRestore();
      store.rebuild();
      expect(redactKnownValues("tempPwKept-445566")).toBe("[redacted:known:ODD_PASSWORD]");
    } finally {
      store.stop();
    }
  });

  test("a slow listing of the temp folder holds up no other folder", async () => {
    const { home, configDir, folder } = setup();
    const temp = folder("T", { ".env.invented": "ODD_PASSWORD=tempPwSlow-121212\n" });
    const other = folder("project", { ".env": "FIRST_PASSWORD=otherPwFirst-343434\n" });
    process.env.TMPDIR = temp;
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const real = fs.promises.readdir.bind(fs.promises);
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const read = spyOn(fs.promises, "readdir").mockImplementation((async (p: string, ...rest: unknown[]) => {
      if (p === temp) await held;
      return (real as any)(p, ...rest);
    }) as never);
    try {
      store.trackCwd(temp);
      store.trackCwd(other);
      fs.writeFileSync(path.join(other, ".env.local"), "LATER_PASSWORD=otherPwLater-565656\n");
      const pass = store.refreshDirs();
      for (let i = 0; i < 100 && redactKnownValues("otherPwLater-565656") === "otherPwLater-565656"; i++) await new Promise((r) => setTimeout(r, 20));
      expect(redactKnownValues("otherPwLater-565656")).toBe("[redacted:known:LATER_PASSWORD]");
      expect(redactKnownValues("tempPwSlow-121212")).toBe("tempPwSlow-121212");
      release();
      await pass;
      store.rebuild();
      expect(redactKnownValues("tempPwSlow-121212")).toBe("[redacted:known:ODD_PASSWORD]");
    } finally {
      release();
      read.mockRestore();
      store.stop();
    }
  });
});

describe("background listings", () => {
  const hangOn = (dir: string) => {
    const real = fs.promises.readdir.bind(fs.promises);
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const calls: string[] = [];
    const spy = spyOn(fs.promises, "readdir").mockImplementation((async (p: string, ...rest: unknown[]) => {
      calls.push(p);
      if (p === dir) await held;
      return (real as any)(p, ...rest);
    }) as never);
    return { release: () => release(), calls, restore: () => { release(); spy.mockRestore(); } };
  };

  test("one folder, one listing: every spelling of it shares the one listing", async () => {
    const { home, configDir, folder } = setup();
    const temp = folder("T", { ".env.invented": "ODD_PASSWORD=sharedPwOdd-616161\n" });
    const link = path.join(home, "T-link");
    fs.symlinkSync(temp, link);
    process.env.TMPDIR = temp;
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const read = spyOn(fs.promises, "readdir");
    try {
      store.trackCwd(temp);
      await store.refreshDirs();
      // The other spellings come later, with the first listing already made: they share it.
      store.trackCwd(link);
      store.trackCwd(`${temp}/`);
      await store.refreshDirs();
      expect(read.mock.calls.filter(([p]) => [temp, link, `${temp}/`].includes(String(p))).length).toBe(1);
      store.rebuild();
      expect(redactKnownValues("sharedPwOdd-616161")).toBe("[redacted:known:ODD_PASSWORD]");
    } finally {
      read.mockRestore();
      store.stop();
    }
  });

  test("a folder tracked while another's listing hangs is listed once refreshDirs resolves", async () => {
    const { home, configDir, folder } = setup();
    const a = folder("T", { ".env.invented": "ODD_PASSWORD=hangPwA-717171\n" });
    const b = folder("big", { ".env.other": "OTHER_PASSWORD=laterPwB-818181\n" });
    for (let i = 0; i < 8_000; i++) fs.writeFileSync(path.join(b, `entry-${i}`), "");
    process.env.TMPDIR = a;
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const hang = hangOn(a);
    try {
      store.trackCwd(a);
      store.trackCwd(b);
      const pass = store.refreshDirs();
      hang.release();
      await pass;
      store.rebuild();
      expect(redactKnownValues("laterPwB-818181")).toBe("[redacted:known:OTHER_PASSWORD]");
    } finally {
      hang.restore();
      store.stop();
    }
  });

  test("while a folder's listing hangs, a new .env.local in it is covered once the next refresh starts", async () => {
    const { home, configDir, folder } = setup();
    const a = folder("T");
    process.env.TMPDIR = a;
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const hang = hangOn(a);
    try {
      store.trackCwd(a);
      // Once the listing of A hangs, a .env.local arrives there.
      for (let i = 0; i < 100 && !hang.calls.includes(a); i++) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 50));
      fs.writeFileSync(path.join(a, ".env.local"), "LOCAL_PASSWORD=hangPwLocal-919191\n");
      void store.refreshDirs();
      for (let i = 0; i < 100 && redactKnownValues("hangPwLocal-919191") === "hangPwLocal-919191"; i++) await new Promise((r) => setTimeout(r, 20));
      expect(redactKnownValues("hangPwLocal-919191")).toBe("[redacted:known:LOCAL_PASSWORD]");
    } finally {
      hang.restore();
      store.stop();
    }
  });

  test("a folder that goes and comes back stays a background folder: no other pass lists it", async () => {
    const { home, configDir, folder } = setup();
    const a = folder("T", { ".env": "TEMP_PASSWORD=backPwFirst-232323\n" });
    process.env.TMPDIR = a;
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const now = Date.now();
    const clock = spyOn(Date, "now");
    try {
      store.trackCwd(a);
      await store.refreshDirs();
      fs.rmSync(a, { recursive: true });
      // Eleven minutes on, the next full listing is due and finds the folder gone.
      clock.mockReturnValue(now + 11 * 60_000);
      await store.refreshDirs();
      store.rebuild();
      expect(redactKnownValues("backPwFirst-232323")).toBe("backPwFirst-232323");
      folder("T", { ".env": "TEMP_PASSWORD=backPwAgain-343434\n" });
      const read = spyOn(fs.promises, "readdir");
      await store.refreshDirs();
      const listed = read.mock.calls.filter(([p]) => p === a).length;
      read.mockRestore();
      store.rebuild();
      expect(listed).toBe(0);
      expect(redactKnownValues("backPwAgain-343434")).toBe("[redacted:known:TEMP_PASSWORD]");
    } finally {
      clock.mockRestore();
      store.stop();
    }
  });
});

describe("a session whose git root is a temp folder", () => {
  test("the root is never listed on the loop either, and its .env is redacted in the first message", () => {
    const { home, configDir, folder } = setup();
    const temp = folder("T", { ".env": "ROOT_PASSWORD=rootPwFirst-131313\n" });
    fs.mkdirSync(path.join(temp, ".git"));
    const sub = folder("T/app");
    process.env.TMPDIR = temp;
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const read = spyOn(fs, "readdirSync");
    try {
      store.trackCwd(sub);
      store.rebuild();
      expect(listedOnLoop(read, temp)).toBe(0);
      expect(listedOnLoop(read, sub)).toBe(1);
      expect(redactKnownValues("rootPwFirst-131313")).toBe("[redacted:known:ROOT_PASSWORD]");
    } finally {
      read.mockRestore();
      store.stop();
    }
  });
});

describe("a session in a folder with very many entries (8,000: tmpfs counts 20 bytes an entry)", () => {
  test("the folder is never listed on the loop; its .env is redacted in the first message", () => {
    const { home, configDir, folder } = setup();
    const big = folder("big", { ".env": "BIG_PASSWORD=bigPwFirst-787878\n" });
    for (let i = 0; i < 8_000; i++) fs.writeFileSync(path.join(big, `entry-${i}`), "");
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const read = spyOn(fs, "readdirSync");
    try {
      store.trackCwd(big);
      store.rebuild();
      expect(listedOnLoop(read, big)).toBe(0);
      expect(redactKnownValues("bigPwFirst-787878")).toBe("[redacted:known:BIG_PASSWORD]");
    } finally {
      read.mockRestore();
      store.stop();
    }
  });
});

describe("a normal folder", () => {
  test("is listed on the loop as before, and its unusual name is redacted in the first message", () => {
    const { home, configDir, folder } = setup();
    const normal = folder("project", { ".env.invented": "ODD_PASSWORD=normalPwOdd-909090\n" });
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const read = spyOn(fs, "readdirSync");
    try {
      store.trackCwd(normal);
      store.rebuild();
      expect(listedOnLoop(read, normal)).toBe(1);
      expect(redactKnownValues("normalPwOdd-909090")).toBe("[redacted:known:ODD_PASSWORD]");
    } finally {
      read.mockRestore();
      store.stop();
    }
  });
});
