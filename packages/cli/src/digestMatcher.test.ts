// The Vault's values as digests: the same text comes out as when this process
// held the values themselves (buildMatcher with `vault`), and nothing it holds
// gives a value back. Every value and name here is made up.
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { digestKey, newDigestSalt, redactionDigests, redactionTargets, sha256 } from "@codecast/shared/contracts/valueDigest";
import { redactionValuesOf } from "@codecast/shared/contracts/secrets";
import { DigestMatcher, digestPages } from "./digestMatcher.js";
import { type KnownValue, buildMatcher, redactWithMatcher } from "./knownValueMatcher.js";

const SALT = "5a".repeat(32);
const feedOf = (values: Array<{ name?: string; value: string }>, salt = SALT) => {
  const key = digestKey(salt);
  return { salt, digests: values.map(({ name, value }) => ({ name: name ?? "", value: redactionDigests(value, key) })) };
};
const none = buildMatcher([]);
const byDigest = (values: KnownValue[], own: KnownValue[] = []) => {
  const m = DigestMatcher.of(feedOf(values));
  const mine = own.length ? buildMatcher(own) : none;
  return (text: string) => redactWithMatcher(text, mine, null, m);
};
const byValue = (values: KnownValue[], own: KnownValue[] = []) => {
  const m = buildMatcher([...values.flatMap(({ name, value }) => redactionTargets(value).map((t) => ({ name, value: t, vault: true as const }))), ...own]);
  return (text: string) => redactWithMatcher(text, m);
};

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test("sha256 agrees with node's at every padding length", () => {
  for (let n = 0; n < 200; n++) {
    const m = Uint8Array.from({ length: n }, (_, i) => (i * 31 + n) & 0xff);
    expect(Buffer.from(sha256(m)).toString("hex")).toBe(createHash("sha256").update(m).digest("hex"));
  }
});

describe("a text comes out as it did when the values were here", () => {
  test("values raw, JSON-escaped, percent-encoded and inside base64, overlapping and sharing beginnings", () => {
    const parts = ["made", "made up", " x", "known", "]", "_", "a", "aa", "aaaa", "é", "日", "😀", "\n", '"', "\\", "/", "+", "%2F", "    ", "22", "=", "Zq7"];
    let hidden = 0;
    for (let seed = 1; seed <= 250; seed++) {
      const next = random(seed);
      const pick = <T,>(list: T[]) => list[Math.floor(next() * list.length)]!;
      const words = (most: number) => Array.from({ length: 1 + Math.floor(next() * most) }, () => pick(parts)).join("");
      // Names no value can stand in, but for one seed in five.
      const name = (i: number) => (seed % 5 ? `N${i}` : words(3));
      const list: KnownValue[] = Array.from({ length: 12 }, (_, i) => ({ value: words(8), name: name(i) }));
      for (let i = 0; i < 24; i++) list.push({ value: pick(list).value + words(2), name: name(12 + i) });
      const values = list.map((v) => ({ ...v, value: v.value.trim() })).filter((v) => v.value.length >= 6);
      if (!values.length) continue;
      const [want, got] = [byValue(values), byDigest(values)];
      const once = (s: string) => JSON.stringify(s).slice(1, -1);
      const forms: Array<(v: string) => string> = [
        (v) => v,
        once,
        (v) => once(once(v)),
        encodeURIComponent,
        (v) => encodeURIComponent(v).replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase()),
        (v) => ` ${Buffer.from("u".repeat(Math.floor(next() * 4)) + v + "~".repeat(Math.floor(next() * 4))).toString("base64")} `,
        (v) => ` ${Buffer.from("u".repeat(Math.floor(next() * 4)) + v + "~".repeat(Math.floor(next() * 4))).toString("base64url")} `,
        (v) => v.slice(0, Math.floor(next() * v.length)),
      ];
      for (let k = 0; k < 20; k++) {
        const text = Array.from({ length: 10 }, () => (next() < 0.2 ? words(3) : pick(forms)(pick(values).value))).join("");
        const expected = want(text);
        if (expected !== text) hidden++;
        // Two values can share the characters of one encoded form; either's name may stand for it.
        const nameless = (s: string) => s.replace(/\[redacted:known:[^\]]*\]/g, "[*]");
        expect({ seed, k, got: nameless(got(text)) }).toEqual({ seed, k, got: nameless(expected) });
      }
    }
    expect(hidden).toBeGreaterThan(3_000);
  }, 60_000);

  test("every length from the shortest to past the widest anchor, at the start, the middle and the end", () => {
    const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
    const next = random(9);
    const values = Array.from({ length: 80 }, (_, i) => ({ name: `L${i + 6}`, value: Array.from({ length: i + 6 }, () => abc[Math.floor(next() * abc.length)]).join("") }));
    values.push({ name: "long", value: "x9".repeat(4096) });
    const got = byDigest(values);
    for (const { name, value } of values) {
      const hid = `[redacted:known:${name}]`;
      expect(got(value)).toBe(hid);
      expect(got(`= ${value}, ${value}`)).toBe(`= ${hid}, ${hid}`);
      expect(got(value.slice(0, 5))).toBe(value.slice(0, 5));
    }
    expect(got("x".repeat(100))).toBe("x".repeat(100));
  });

  test("a stored URL's password, a file's lines and a sign-in's cookies", () => {
    const pem = ["-----BEGIN PRIVATE KEY-----", ...Array.from({ length: 12 }, (_, i) => Buffer.from(`made up key line ${i} ${"z".repeat(26)}`).toString("base64")), "-----END PRIVATE KEY-----"].join("\n");
    const values: KnownValue[] = [
      { name: "db", value: "postgres://app:p%40ss-W0rd77@db.example.com/x" },
      ...redactionValuesOf("file", { filename: "k.json", content: JSON.stringify({ private_key: pem, client_secret: "made-up-client-000111" }) }).map((value) => ({ name: "sa", value })),
      ...redactionValuesOf("key", { value: "q8".repeat(6000) }).map((value) => ({ name: "huge", value })),
    ];
    const own = [{ name: "MY_TOKEN", value: "zq7Kp2Lm9Xw4" }, { name: "SAME", value: "made-up-client-000111" }];
    const [want, got] = [byValue(values, own), byDigest(values, own)];
    const texts = [
      "psql postgres://app:p%40ss-W0rd77@db.example.com/x",
      "PGPASSWORD=p@ss-W0rd77 psql",
      pem,
      JSON.stringify({ private_key: pem }),
      JSON.stringify(JSON.stringify({ private_key: pem })),
      pem.split("\n")[4]!,
      "q8".repeat(6000),
      "zq7Kp2Lm9Xw4 made-up-client-000111",
    ];
    for (const text of texts) {
      expect(got(text)).toBe(want(text));
      expect(got(text)).toContain("[redacted:known:");
    }
    // Where this machine and the Vault hold the same value, the Vault's name wins.
    expect(got("made-up-client-000111")).toBe("[redacted:known:sa]");
  });
});

test("a second pass changes nothing, also where one list's value is the other's name", () => {
  const digests = DigestMatcher.of(feedOf([{ name: "stripe-live-key", value: "zq7Kp2Lm9Xw4-pay" }, { name: "b", value: "MY_LOCAL_TOKEN" }, { name: "c", value: "redacted" }]));
  const own = buildMatcher([{ name: "MY_LOCAL_TOKEN", value: "vb8Rt3Nn5Yc6" }, { name: "Y", value: "stripe-live-key" }, { name: "Y2", value: "stripe-live-key1" }]);
  const pass = (t: string) => redactWithMatcher(t, own, null, digests);
  const once = pass("zq7Kp2Lm9Xw4-pay vb8Rt3Nn5Yc6 redacted");
  expect(once).toBe("[redacted:known:stripe-live-key] [redacted:known:MY_LOCAL_TOKEN] redacted");
  expect(pass(once)).toBe(once);
  // Only a marker this process could have written is passed over.
  expect(pass("[redacted:known:zq7Kp2Lm9Xw4-pay]")).toBe("[redacted:known:[redacted:known:stripe-live-key]]");
});

test("a list that came in pages, a salt each, hides what the same list whole does, under the same names", async () => {
  const parts = ["made", "made up", " x", "known", "]", "a", "aa", "é", "\n", '"', "/", "%2F", "22", "Zq7"];
  let hidden = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const next = random(seed);
    const words = (most: number) => Array.from({ length: 1 + Math.floor(next() * most) }, () => parts[Math.floor(next() * parts.length)]!).join("");
    // One seed in five has names that values stand in, also names of another page.
    const values = Array.from({ length: 30 }, (_, i) => ({ value: words(8).trim(), name: seed % 5 ? `N${i}` : words(3) })).filter((v) => v.value.length >= 6);
    // The same value on two pages: the earlier page's name stands for it.
    values.push({ value: values[0]!.value, name: "again" });
    const whole = DigestMatcher.of(feedOf(values));
    const cut = 1 + Math.floor(next() * (values.length - 1));
    const pages = await digestPages([feedOf(values.slice(0, cut), newDigestSalt()), feedOf(values.slice(cut), newDigestSalt())]);
    expect([...pages.markers].sort()).toEqual([...whole.markers].sort());
    for (let k = 0; k < 20; k++) {
      const text = Array.from({ length: 10 }, () => (next() < 0.3 ? words(3) : values[Math.floor(next() * values.length)]!.value)).join("");
      const want = redactWithMatcher(text, none, null, whole);
      if (want !== text) hidden++;
      expect({ seed, k, got: redactWithMatcher(text, none, null, pages) }).toEqual({ seed, k, got: want });
    }
  }
  expect(hidden).toBeGreaterThan(600);
});

test("what the server sends holds no value, and no two replies can be compared", () => {
  // No four characters of it are all hex, or a random salt would hold them by chance.
  const value = "made-up-Zz0-secret-88zz";
  const [one, two] = [feedOf([{ name: "n", value }], newDigestSalt()), feedOf([{ name: "n", value }], newDigestSalt())];
  for (const feed of [one, two]) {
    const raw = Buffer.from(feed.digests[0]!.value, "base64").toString("latin1");
    for (let i = 0; i + 4 <= value.length; i++) expect(raw.includes(value.slice(i, i + 4)) || JSON.stringify(feed).includes(value.slice(i, i + 4))).toBe(false);
  }
  expect(one.digests[0]!.value).not.toBe(two.digests[0]!.value);
});

test("a cut digest or a bad salt is refused whole", () => {
  const feed = feedOf([{ name: "n", value: "made-up-value-1" }]);
  expect(() => DigestMatcher.of({ ...feed, digests: [{ name: "n", value: feed.digests[0]!.value.slice(0, 8) }] })).toThrow();
  expect(() => DigestMatcher.of({ ...feed, salt: "" })).toThrow();
});

test("a Vault of 200,000 values loads and searches in time a daemon can spare", () => {
  const next = random(3);
  const word = (n: number) => Array.from({ length: n }, () => "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(next() * 56)]).join("");
  const values = Array.from({ length: 200_000 }, (_, i) => ({ name: `made${i % 900}`, value: i % 3 ? `${word(6 + (i % 50))}` : `made up line that many share, number ${i}` }));
  const at = [performance.now()];
  const lap = () => { at.push(performance.now()); return Math.round(at.at(-1)! - at.at(-2)!); };
  const feed = feedOf(values);
  const digesting = lap();
  const m = DigestMatcher.of(feed);
  const loading = lap();
  const line = "const result = await fetch(url, { headers }); // ordinary text in packages/cli/src/daemon.ts made up line that many share, no\n";
  const text = line.repeat(Math.ceil(1_000_000 / line.length));
  redactWithMatcher(text, none, null, m);
  lap();
  redactWithMatcher(text, none, null, m);
  const searching = lap();
  console.log({ digesting, loading, searching });
  expect(loading).toBeLessThan(5_000);
  expect(searching).toBeLessThan(3_000);
}, 60_000);
