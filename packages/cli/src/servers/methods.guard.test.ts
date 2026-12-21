// A method SyncService gains is a decision nobody made until it is listed: does
// it name a session, a conversation, a folder, or only this machine? Each method
// is in exactly one of the lists in test-helpers/syncMethods.ts, and the router
// treats the list's members the way the list says (against the real class, with
// its methods swapped for recorders so nothing reaches a network).

import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SyncService } from "../syncService.js";
import { INTERNAL, KEYED, MACHINE, SPECIAL } from "../test-helpers/syncMethods.js";
import { serversHarness } from "../test-helpers/serversHarness.js";
import { routedSync } from "./boot.js";
import { FREE_TEXT_ARG, PATH_ARG, TRANSCRIPT_ARG } from "./routedSync.js";

const h = serversHarness("servers-methods-");
const LISTS = { SPECIAL, KEYED, MACHINE, INTERNAL } as const;
const proto = SyncService.prototype as unknown as Record<string, unknown>;
const METHODS = Object.getOwnPropertyNames(SyncService.prototype).filter((n) => n !== "constructor" && typeof proto[n] === "function");

describe("every SyncService method is classified once", () => {
  test("no method is missing from the lists, listed twice, or listed after it was removed", () => {
    const where = new Map<string, string[]>();
    for (const [list, names] of Object.entries(LISTS)) for (const n of names) where.set(n, [...(where.get(n) ?? []), list]);
    expect(METHODS.filter((m) => !where.has(m)), "add each to test-helpers/syncMethods.ts").toEqual([]);
    expect([...where].filter(([, l]) => l.length > 1).map(([n]) => n)).toEqual([]);
    expect([...where.keys()].filter((n) => !METHODS.includes(n)), "removed from SyncService").toEqual([]);
  });

  test("the router's own cases are the special list", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "routedSync.ts"), "utf-8");
    const member = source.slice(source.indexOf("switch (prop)"), source.indexOf("default: return (...args: any[]) => this.keyed"));
    const cases = [...member.matchAll(/case "(\w+)":/g)].map((m) => m[1]);
    expect(cases.sort()).toEqual([...SPECIAL].sort());
  });

  test("a folder, a transcript or a free-text argument is declared only for a method that names things", () => {
    for (const table of [PATH_ARG, FREE_TEXT_ARG, TRANSCRIPT_ARG]) for (const m of Object.keys(table)) expect((KEYED as readonly string[]).includes(m), m).toBe(true);
  });
});

describe("the router routes each class the way its list says", () => {
  const originals = new Map<string, unknown>();
  afterEach(() => {
    for (const [m, f] of originals) proto[m] = f;
    originals.clear();
  });

  /** Swap a method for a recorder of which service it was called on; returns what service names it saw. */
  function record(methods: readonly string[]): { servers: string[] } {
    const out = { servers: [] as string[] };
    for (const m of methods) {
      if (!originals.has(m)) originals.set(m, proto[m]);
      proto[m] = function (this: SyncService) {
        const services: Map<string, SyncService> = (routedSync() as any).services;
        out.servers.push([...services].find(([, s]) => s === this)?.[0] ?? "?");
        return undefined;
      };
    }
    return out;
  }

  test("a keyed method goes to the server what it names is pinned to, as a bare id or as a field of an object", async () => {
    const svc = h.boot();
    routedSync()!.ledger.pin("sess-w", "conv-w", "work");
    for (const probe of [(): unknown[] => Array(6).fill("conv-w"), (): unknown[] => [{ conversationId: "conv-w", session_id: "sess-w" }]]) {
      const seen = record(KEYED);
      for (const m of KEYED) await (svc as any)[m](...probe());
      expect(seen.servers.length, "a call never reached a service").toBe(KEYED.length);
      const stray = KEYED.filter((_, i) => seen.servers[i] !== "work");
      expect(stray, `named a work conversation and went elsewhere`).toEqual([]);
    }
  });

  test("a machine method and an internal helper go to the default, even beside a pinned conversation", async () => {
    const svc = h.boot();
    routedSync()!.ledger.pin("sess-w", "conv-w", "work");
    const names = [...MACHINE, ...INTERNAL];
    const seen = record(names);
    for (const m of names) await (svc as any)[m]();
    expect(names.filter((_, i) => seen.servers[i] !== "default")).toEqual([]);
  });
});
