// The known-value list at the size a team's Vault reaches: found the same way as
// by trying every value at every place, fast when beginnings are shared, and
// built beside a daemon that goes on hiding everything it hid before.
// Every value and name here is made up.
import { afterEach, describe, expect, test } from "bun:test";
import { type KnownValue, KnownValueStore, buildMatcher, redactKnownValues, redactWithMatcher, setKnownValuesForTest } from "./knownValueRedaction.js";

afterEach(() => setKnownValuesForTest(null));

/** A repeatable random source, so a failure names its seed. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Form = { value: string; marker: string };

/** The list by its rules, every form searched for in the markers on its own. */
function plainForms(values: KnownValue[]): Form[] {
  const names = new Map<string, string | undefined>();
  for (const { value, name } of values) if (!names.has(value) || (names.get(value) === undefined && name)) names.set(value, name);
  const markerOf = (name?: string) => (name ? `[redacted:known:${name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64)}]` : "[redacted:known]");
  const markers = ["[redacted:known]", ...[...names.values()].map(markerOf)].join("\n");
  const out = new Map<string, string>();
  for (const [value, name] of names) {
    if (markers.includes(value)) continue;
    const once = JSON.stringify(value).slice(1, -1);
    const encoded = [encodeURIComponent(value), encodeURIComponent(value).replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase())];
    const bytes = Buffer.from(value, "utf-8");
    for (let offset = 0; offset < 3; offset++) {
      const core = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64").slice(Math.ceil((8 * offset) / 6), Math.floor((8 * (offset + bytes.length)) / 6));
      encoded.push(core, core.replace(/\+/g, "-").replace(/\//g, "_"));
    }
    for (const form of [value, once, JSON.stringify(once).slice(1, -1), ...encoded.filter((f) => f.length >= 8)]) {
      if (!markers.includes(form) && !out.has(form)) out.set(form, markerOf(name));
    }
  }
  return [...out].map(([value, marker]) => ({ value, marker })).sort((a, b) => b.value.length - a.value.length);
}

/** The longest form at each place, by trying them all. */
function plainRedact(text: string, forms: Form[]): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const hit = forms.find((f) => text.startsWith(f.value, i));
    out += hit ? hit.marker : text[i];
    i += hit ? hit.value.length : 1;
  }
  return out;
}

const vault = (value: string, name: string): KnownValue => ({ value, name, vault: true });

describe("values that share their beginning", () => {
  test("the longest one that stands there is found, not its nearest neighbour", () => {
    const m = buildMatcher([vault("made up", "two"), vault("made up x", "three"), vault("made up x and more", "four"), vault("made u", "one")]);
    const hide = (text: string) => redactWithMatcher(text, m);
    expect(hide("made up y")).toBe("[redacted:known:two] y");
    expect(hide("made up x and less")).toBe("[redacted:known:three] and less");
    expect(hide("made up x and more")).toBe("[redacted:known:four]");
    expect(hide("made uq")).toBe("[redacted:known:one]q");
    expect(hide("made up")).toBe("[redacted:known:two]");
    expect(hide("made !")).toBe("made !");
  });

  test("the list and the hidden text are the same as by trying every form at every place", () => {
    const parts = ["made", "made up", " x", "known", "[", "]", "_", "a", "aa", "aaaa", "é", "日", "😀", "\n", '"', "\\", "/", "+", "%2F", "    ", "22", "="];
    let hidden = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed);
      const pick = <T,>(list: T[]) => list[Math.floor(next() * list.length)]!;
      const words = (most: number) => Array.from({ length: 1 + Math.floor(next() * most) }, () => pick(parts)).join("");
      const list: KnownValue[] = Array.from({ length: 12 }, () => vault(words(6), words(3)));
      // Chains: each a beginning of the next.
      for (let i = 0; i < 24; i++) list.push(vault(pick(list).value + words(2), words(3)));
      const values = list.filter((v) => v.value.length >= 6);
      const forms = plainForms(values);
      const m = buildMatcher(values);
      const found = [...m.buckets.values()].flat().map((e) => `${e.value}\0${e.marker}`).sort();
      expect({ seed, found }).toEqual({ seed, found: forms.map((f) => `${f.value}\0${f.marker}`).sort() });
      for (let k = 0; k < 20 && forms.length; k++) {
        // Whole forms of every kind, forms cut short, and plain words, run together.
        const text = Array.from({ length: 10 }, () => { const f = pick(forms).value; return pick([f, f, f.slice(0, Math.floor(next() * f.length)), words(3)]); }).join("");
        const want = plainRedact(text, forms);
        if (want !== text) hidden++;
        expect({ seed, k, got: redactWithMatcher(text, m) }).toEqual({ seed, k, got: want });
      }
    }
    expect(hidden).toBeGreaterThan(2_000);
  }, 60_000);

  /**
   * How much `run` looks at strings, the same on every machine however busy it is. A look at one place (LOOKS) and
   * each question Array.sort asks count 1; a search through a text (SEARCHES) counts the length of that text.
   * Not counted: `===`, `<` and `text[i]`, so neither is the merge in sorted(), which compares with `<` alone.
   */
  const LOOKS = ["charCodeAt", "codePointAt", "charAt", "startsWith", "endsWith", "slice", "substring", "localeCompare"];
  const SEARCHES = ["includes", "indexOf", "lastIndexOf"];
  const comparisons = (run: () => void): number => {
    let count = 0;
    const undo: Array<() => void> = [];
    const swap = (on: any, key: string, make: (was: any) => any) => {
      const was = on[key];
      on[key] = make(was);
      undo.push(() => { on[key] = was; });
    };
    try {
      for (const key of [...LOOKS, ...SEARCHES]) {
        const searches = SEARCHES.includes(key);
        swap(String.prototype, key, (was) => function (this: string, a: any, b: any) { count += searches ? this.length : 1; return was.call(this, a, b); });
      }
      swap(Array.prototype, "sort", (was) => function (this: unknown[], by?: (a: any, b: any) => number) {
        return was.call(this, by && ((a: any, b: any) => { count++; return by(a, b); }));
      });
      run();
    } finally { for (const back of undo) back(); }
    return count;
  };

  test("loading and searching do not grow with the number that share it, in values and names alike", () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => vault(`made up line ${(i * 7919) % n} of ${n}`, `made_up_${i % (n / 5)}`));
    const text = Array.from({ length: 2_000 }, (_, i) => `made up line x${i}`).join("\n");
    const [few, many] = [list(4_000), list(32_000)];
    const [fewM, manyM] = [buildMatcher(few), buildMatcher(many)];
    const loading = comparisons(() => buildMatcher(many)) / comparisons(() => buildMatcher(few));
    const searching = comparisons(() => redactWithMatcher(text, manyM)) / comparisons(() => redactWithMatcher(text, fewM));
    // Eight times the values and names: about 8 times the loading and hardly more searching. Searching the markers for
    // each form in turn makes loading about 66 times; walking a bucket with startsWith or slice makes searching about 8.
    expect(loading).toBeGreaterThan(4);
    expect(loading).toBeLessThan(12);
    expect(searching).toBeLessThan(2);
  }, 60_000);
});

describe("a rebuild on a running daemon", () => {
  const setup = (count: number) => {
    const held = { of: Array.from({ length: count }, (_, i) => vault(`made up line ${i}, kept`, `made_up_${i % 800}`)) as KnownValue[] };
    const env = { of: {} as Record<string, string> };
    const lines: string[] = [];
    const store = new KnownValueStore({ home: "/nonexistent", configDir: "/nonexistent/c", env: () => env.of, vault: { values: () => held.of, refresh: async () => true }, log: (l) => lines.push(l) });
    return { held, env, store, lines };
  };
  const shows = (n: number) => redactKnownValues(`see made up line ${n}, kept.`).includes("line");

  test("every value hidden before stays hidden at every turn of the loop, a new one is hidden from the first, and a renamed one never shows", async () => {
    const t = setup(20_000);
    try {
      await t.store.refreshVault();
      t.held.of = [...t.held.of.map((v) => ({ ...v, name: "renamed" })), vault("made up line new, kept", "fresh"), vault("made up line 5, kept and longer", "longer")];
      const done = t.store.rebuildSoon();
      let over = false;
      void done.then(() => { over = true; });
      let turns = 0;
      while (!over) {
        for (let n = turns % 97; n < 20_000; n += 97) if (shows(n)) throw new Error(`line ${n} showed at turn ${turns}`);
        expect(redactKnownValues("made up line new, kept")).toBe("[redacted:known:fresh]");
        // The new value holds an old one: whichever list knows the longer one wins.
        expect(redactKnownValues("made up line 5, kept and longer")).toBe("[redacted:known:longer]");
        turns++;
        await new Promise((r) => setImmediate(r));
      }
      expect(turns).toBeGreaterThan(3);
      expect(redactKnownValues("made up line 7, kept")).toBe("[redacted:known:renamed]");
    } finally { t.store.stop(); }
  }, 60_000);

  test.each(["at once", "after some pieces"])("a build that fails %s leaves the old list whole, and the next one goes through", async (when) => {
    const t = setup(20_000);
    try {
      await t.store.refreshVault();
      const cover = (t.store as any).cover;
      if (when === "after some pieces") (t.store as any).cover = () => {};
      const good = t.held.of;
      // Half an emoji cannot be percent-encoded, so its build throws.
      t.held.of = [...good, vault("made up \ud83d half", "broken")];
      await t.store.refreshVault();
      expect(t.lines.some((l) => l.includes("rebuild failed"))).toBe(true);
      expect(Array.from({ length: 200 }, (_, i) => i * 100).filter(shows)).toEqual([]);
      (t.store as any).cover = cover;
      t.held.of = [...good, vault("made up line new, kept", "fresh")];
      await t.store.refreshVault();
      expect(redactKnownValues("made up line new, kept")).toBe("[redacted:known:fresh]");
    } finally { t.store.stop(); }
  }, 60_000);

  test("values that change while a build runs are hidden at once and in force when their call resolves; a stop ends it", async () => {
    const t = setup(20_000);
    try {
      await t.store.refreshVault();
      t.held.of = [...t.held.of, vault("made up line first, kept", "first")];
      const one = t.store.rebuildSoon();
      await new Promise((r) => setImmediate(r));
      t.env.of = { MADE_TOKEN: "zq7Kp2Lm9Xw4" };
      const two = t.store.rebuildSoon();
      expect(redactKnownValues("made up line first, kept zq7Kp2Lm9Xw4")).toBe("[redacted:known:first] [redacted:known:MADE_TOKEN]");
      await Promise.all([one, two]);
      expect(redactKnownValues("made up line first, kept zq7Kp2Lm9Xw4")).toBe("[redacted:known:first] [redacted:known:MADE_TOKEN]");

      // Back to an older set while a build of the newer one runs: the newer one is never put in force.
      const [before, after] = [t.held.of, [...t.held.of, vault("made up line late, kept", "late")]];
      t.held.of = after;
      const late = t.store.rebuildSoon();
      t.held.of = before;
      t.store.rebuild();
      await late;
      expect(redactKnownValues("made up line late, kept")).toBe("made up line late, kept");

      t.held.of = after;
      const cut = t.store.rebuildSoon();
      t.store.stop();
      await cut;
      expect(redactKnownValues("made up line 1, kept")).toBe("made up line 1, kept");
    } finally { t.store.stop(); }
  }, 60_000);

  test("the Vault's first list after a start is in force as soon as it has arrived", async () => {
    const list = Array.from({ length: 20_000 }, (_, i) => vault(`made up line ${i}, kept`, `made_up_${i % 800}`));
    let held: KnownValue[] = [];
    let land = () => {};
    const store = new KnownValueStore({
      home: "/nonexistent", configDir: "/nonexistent/c", env: () => ({}),
      vault: { values: () => held, refresh: () => new Promise<boolean>((r) => { land = () => { held = list; r(true); }; }), settled: () => held.length > 0 },
    });
    try {
      store.start();
      expect(shows(1)).toBe(true);
      land();
      // The loop gets no turn here: only what already waits on the answer runs.
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(Array.from({ length: 200 }, (_, i) => i * 100).filter(shows)).toEqual([]);
      await store.whenVaultSettled();
      expect(store.vaultWait()).toBe(null);
    } finally { store.stop(); }
  }, 60_000);

  test("112,000 values that share a beginning hold the loop for a small part of the build", async () => {
    const t = setup(112_000);
    try {
      await t.store.refreshVault();
      t.held.of = [...t.held.of, vault("made up line new, kept", "fresh")];
      let last = performance.now();
      let longest = 0;
      const beat = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; };
      const timer = setInterval(beat, 1);
      const t0 = performance.now();
      await t.store.refreshVault();
      beat();
      clearInterval(timer);
      // About a twentieth on a quiet machine; the whole build when it runs in one go.
      expect(longest).toBeLessThan((performance.now() - t0) / 3);
    } finally { t.store.stop(); }
  }, 60_000);
});
