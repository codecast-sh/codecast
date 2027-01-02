// `cast remote move`, `back`, `push` and `pull` copy files before the server changes the session's machine, so a held
// machine at either end has to stop them before the copy: nothing woken, sent, fetched or cleared.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as os from "node:os";
import { Command } from "commander";
import { anyApi, getFunctionName } from "convex/server";
import { COMMAND_GROUPS, type GroupDeps } from "../commandGroups";
import { registerRemoteCommandWith, type REMOTE_DEPS } from "./cli";
import { placementRefusal } from "./holdCheck";

const LAPTOP = "laptop", BOX = "box", HOST = "i-box", SECOND = "second-box";
let exit: ReturnType<typeof spyOn>, errors: ReturnType<typeof spyOn>, logs: ReturnType<typeof spyOn>;
beforeEach(() => {
  exit = spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  errors = spyOn(console, "error").mockImplementation(() => {});
  logs = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => { for (const s of [exit, errors, logs]) s.mockRestore(); });

/** One run of a verb against a server that holds `held`. `learned`: the registry knows the host's device id. */
async function run(verb: string, args: string[], o: { held?: string; owner?: string; learned?: boolean; heldOnceReached?: boolean; scaleway?: "names itself" | "silent"; unconfirmed?: boolean; second?: boolean } = {}) {
  const did: string[] = [];
  const copiedTo: string[] = [];
  const asked: Array<{ from: string[]; to: string[] }> = [];
  let reached = false;
  const query = async (fn: any, a: any) => {
    switch (typeof fn === "string" ? fn : getFunctionName(fn)) {
      case "devices:listDevices": return [{ device_id: LAPTOP, online: true }, { device_id: BOX, is_remote: true, online: true, cloud_host: { instance_id: HOST } }, ...(o.second ? [{ device_id: SECOND, is_remote: true, online: true, cloud_host: { instance_id: "i-second" } }] : [])];
      case "devices:resolveConversationBySession": return { _id: "conv", owner_device_id: o.owner };
      case "moveRefusals:copyRefusal": {
        asked.push({ from: a.from_device_ids, to: a.to_device_ids });
        const held = o.heldOnceReached && !reached ? undefined : o.held;
        return held && [...a.from_device_ids, ...a.to_device_ids, o.owner].includes(held) ? `${held} is kept for its records` : null;
      }
      case "cloud:hostSessionsPage": return { rows: [], cursor: null, done: true };
      default: throw new Error("not a query these commands make");
    }
  };
  const copy = (what: string) => async () => { did.push(what); throw new Error("copied"); };
  const program = new Command().exitOverride();
  registerRemoteCommandWith(program, {
    convexClient: async () => ({ client: { query, mutation: async () => { did.push("mutation"); } }, token: "t", api: anyApi }),
    resolveTransferHost: async () => { did.push("wake"); reached = true; return { host: { address: "198.51.100.1", user: "u", keyPath: "/k", remoteBaseDir: "/home/u/work" }, ...(o.scaleway ? {} : { cloudId: HOST, ...(o.unconfirmed ? {} : { deviceId: BOX }) }) }; },
    resolveDeviceHost: async (id: string) => { did.push(`wake ${id}`); reached = true; return { host: { address: `${id}.example`, user: "u", keyPath: "/k", remoteBaseDir: "/home/u/work" }, cloudId: id === BOX ? HOST : "i-second", deviceId: id }; },
    readHostDeviceId: () => (o.scaleway === "names itself" ? BOX : undefined),
    resolveLocalSession: () => ({ cwd: os.tmpdir() }) as never,
    pushSession: copy("push"), pullSession: copy("pull"), performMoveToRemote: async (host: { address: string }) => { copiedTo.push(host.address); return copy("move")(); },
    readCloudHosts: () => o.scaleway ? [] : [{ id: HOST, ...(o.learned === false ? {} : { deviceId: BOX }) }, ...(o.second ? [{ id: "i-second", deviceId: SECOND }] : [])] as never,
    readMoves: () => ({ s1: { localCwd: "/l", remoteCwd: "/r" } }) as never,
    writeMoves: () => { did.push("record"); },
    deviceId: () => LAPTOP,
  } as unknown as typeof REMOTE_DEPS);
  const error = await program.parseAsync(["remote", verb, "s1", ...args], { from: "user" }).then(() => null, (e: Error) => e.message);
  return { did, copiedTo, asked, error, said: errors.mock.calls.flat().join("\n") };
}

const VERBS = [["move", "out"], ["push", "out"], ["back", "home"], ["pull", "home"]] as const;
const copies = { move: "move", push: "push", back: "pull", pull: "pull" };

for (const [verb, way] of VERBS) {
  // The session is on the end its files leave from.
  const owner = way === "out" ? LAPTOP : BOX;

  test(`${verb}: a hold on either machine stops it before the host is even woken`, async () => {
    for (const held of [LAPTOP, BOX]) for (const learned of [true, false]) {
      const r = await run(verb, ["--host", HOST], { held, owner, learned });
      expect(r).toMatchObject({ did: [], error: "exit 1", said: expect.stringContaining(`${held} is kept for its records. Nothing was copied.`) });
      expect(r.asked).toEqual([way === "out" ? { from: [LAPTOP], to: [BOX] } : { from: [BOX], to: [LAPTOP] }]);
    }
  });

  test(`${verb}: a host found held only once it is reached is left as it is`, async () => {
    for (const args of [[], ["--host", HOST]]) {
      const r = await run(verb, args, { held: BOX, heldOnceReached: true, owner });
      expect(r).toMatchObject({ did: ["wake"], error: "exit 1" });
    }
  });

  test(`${verb}: a Mac in no cloud registry is asked who it is; held, or not able to say, it is left as it is`, async () => {
    // The session's own machine is not the held one, so only the Mac's answer can stop it.
    const there = { owner: LAPTOP, scaleway: "names itself" } as const;
    for (const args of [[], ["--host", "mac-1"]]) {
      expect(await run(verb, args, { ...there, held: BOX })).toMatchObject({ did: ["wake"], error: "exit 1", said: expect.stringContaining("kept for its records") });
      expect(await run(verb, args, { ...there, scaleway: "silent" })).toMatchObject({ did: ["wake"], error: "exit 1", said: expect.stringContaining("Couldn't tell which codecast machine u@198.51.100.1 is") });
      expect(await run(verb, args, there)).toMatchObject({ did: ["wake", copies[verb]], error: "copied" });
    }
  });

  test(`${verb}: a cloud host that cannot say which machine it is, is left as it is whatever id the registry has`, async () => {
    for (const args of [[], ["--host", HOST]]) {
      expect(await run(verb, args, { owner: LAPTOP, unconfirmed: true })).toMatchObject({ did: ["wake"], error: "exit 1", said: expect.stringContaining("Couldn't tell which codecast machine") });
    }
  });

  test(`${verb}: with nothing held it copies`, async () => {
    const r = await run(verb, ["--host", HOST], { owner });
    expect(r).toMatchObject({ did: ["wake", copies[verb]], error: "copied" });
  });
}

test("a move to a device named by id, as the app asks for one, is refused before the wake", async () => {
  expect(await run("move", ["--to-device", BOX], { held: BOX, owner: LAPTOP })).toMatchObject({ did: [], error: "exit 1" });
});

test("a move to the second of two open hosts copies there, and one whose --host is another machine copies nothing", async () => {
  const two = { owner: LAPTOP, second: true };
  expect(await run("move", ["--to-device", SECOND], two)).toMatchObject({ did: [`wake ${SECOND}`, "move"], copiedTo: [`${SECOND}.example`], error: "copied" });
  expect(await run("move", ["--host", HOST, "--to-device", SECOND], two)).toMatchObject({ did: ["wake"], copiedTo: [], error: "exit 1", said: expect.stringContaining("is device box, not second-b. Nothing was copied.") });
  // An older Mac, which no cloud registry holds, is asked who it is.
  expect(await run("move", ["--to-device", SECOND], { ...two, scaleway: "names itself" })).toMatchObject({ did: ["wake"], copiedTo: [], error: "exit 1" });
  expect(await run("move", ["--to-device", BOX], { owner: LAPTOP, scaleway: "names itself" })).toMatchObject({ did: ["wake", "move"], error: "copied" });
});

test("loaded as the cast binary loads it, cast remote reaches its own readers", async () => {
  const program = new Command().exitOverride();
  const register = await COMMAND_GROUPS.find((g) => g.token === "remote")!.load();
  register(program, {} as GroupDeps);
  const error = await program.parseAsync(["remote", "back", "no-such-session"], { from: "user" }).then(() => null, (e: Error) => e.message);
  expect(error).toBe("exit 1");
  expect(errors.mock.calls.flat().join("\n")).toContain("No recorded move for no-such-session.");
});

test("a session on a held machine is not fetched when no host is named", async () => {
  expect(await run("back", [], { held: BOX, owner: BOX })).toMatchObject({ did: [], error: "exit 1" });
});

test("a cloud start asks about the session by its conversation, for every machine the host may be and the one that sends", async () => {
  const asked: object[] = [];
  const server = { token: "t", api: anyApi, client: { query: async (fn: any, a: any) => {
    expect(getFunctionName(fn)).toBe("moveRefusals:placementRefusal");
    asked.push(a);
    return "held";
  } } };
  expect(await placementRefusal(server, "conv", LAPTOP, [undefined, BOX, SECOND, BOX])).toBe("held");
  expect(asked).toEqual([{ api_token: "t", conversation_id: "conv", device_ids: [BOX, SECOND], from_device_id: LAPTOP }]);
  // With a host nobody can name before it is reached, the sender is still asked about.
  expect(await placementRefusal(server, "conv", LAPTOP, [undefined])).toBe("held");
  expect(asked[1]).toMatchObject({ device_ids: [], from_device_id: LAPTOP });
});
