import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { syncOnce } from "./engine.js";
import { FOLDER, fakeServer, sha } from "./engine.testkit.js";



function machine(server: ReturnType<typeof fakeServer>, name: string, clock: { t: number }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `data-${name}-`));
  const stateDir = path.join(home, ".codecast", "data-sync");
  const file = (rel: string) => path.join(home, FOLDER, rel);
  return {
    home,
    stateDir,
    sync: () => syncOnce({ home, stateDir, api: server.forDevice(name), now: () => clock.t }),
    write(rel: string, text: string, at = clock.t - 10_000) {
      fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
      fs.writeFileSync(file(rel), text);
      fs.utimesSync(file(rel), new Date(at), new Date(at));
    },
    read: (rel: string) => (fs.existsSync(file(rel)) ? fs.readFileSync(file(rel), "utf8") : null),
    rm: (rel: string) => fs.rmSync(file(rel)),
  };
}

describe("data sync between machines", () => {
  test("files made on one machine reach the other, in nested folders and across pages", async () => {
    const server = fakeServer();
    const clock = { t: Date.now() };
    const laptop = machine(server, "laptop", clock);
    const host = machine(server, "host", clock);
    laptop.write("a.json", "{\"a\":1}");
    laptop.write("suggest/b.json", "b");
    laptop.write("suggest/c.json", "c");
    expect((await laptop.sync()).pushed).toBe(3);
    const r = await host.sync();
    expect(r.pulled).toBe(3);
    expect([host.read("a.json"), host.read("suggest/b.json"), host.read("suggest/c.json")]).toEqual(["{\"a\":1}", "b", "c"]);
    // Nothing changed: a pass sends and takes nothing.
    expect(await host.sync()).toMatchObject({ pushed: 0, pulled: 0 });
    expect(await laptop.sync()).toMatchObject({ pushed: 0, pulled: 0 });
  });

  test("an edit and a deletion travel both ways, and identical content is sent once", async () => {
    const server = fakeServer();
    const clock = { t: Date.now() };
    const laptop = machine(server, "laptop", clock);
    const host = machine(server, "host", clock);
    laptop.write("a", "one");
    await laptop.sync();
    await host.sync();
    host.write("a", "two");
    host.write("copy", "two");
    await host.sync();
    await laptop.sync();
    expect([laptop.read("a"), laptop.read("copy")]).toEqual(["two", "two"]);
    laptop.rm("a");
    await laptop.sync();
    expect((await host.sync()).deletedHere).toBe(1);
    expect(host.read("a")).toBeNull();

    // A deletion that empties a folder takes the folder with it.
    laptop.write("deep/er/x", "x");
    await laptop.sync();
    await host.sync();
    laptop.rm("deep/er/x");
    // Its own commit of the file comes back in this pull; that is no reason to bring the file back.
    expect(await laptop.sync()).toMatchObject({ pulled: 0, pushed: 1 });
    expect(await host.sync()).toMatchObject({ deletedHere: 1 });
    expect(fs.existsSync(path.join(host.home, FOLDER, "deep"))).toBe(false);
    expect(server.rows.get(`${FOLDER}/a`)?.deleted).toBe(true);
  });

  test("a file both machines changed keeps the newer write, and the older one is set aside", async () => {
    const server = fakeServer();
    const clock = { t: Date.now() };
    const laptop = machine(server, "laptop", clock);
    const host = machine(server, "host", clock);
    laptop.write("f", "base");
    await laptop.sync();
    await host.sync();
    laptop.write("f", "laptop edit", clock.t - 9_000);
    host.write("f", "host edit, later", clock.t - 5_000);
    await laptop.sync();
    const r = await host.sync();
    expect(r.conflicts).toEqual([`${FOLDER}/f`]);
    await laptop.sync();
    expect([laptop.read("f"), host.read("f")]).toEqual(["host edit, later", "host edit, later"]);
    const aside = path.join(host.stateDir, "conflicts", FOLDER);
    expect(fs.readdirSync(aside).map((n) => fs.readFileSync(path.join(aside, n), "utf8"))).toEqual(["laptop edit"]);
  });

  test("a file still being written waits for the next pass", async () => {
    const server = fakeServer();
    const clock = { t: Date.now() };
    const laptop = machine(server, "laptop", clock);
    laptop.write("busy", "half", clock.t);
    laptop.write("x.json.123.tmp", "partial");
    expect((await laptop.sync()).pushed).toBe(0);
    clock.t += 5_000;
    expect((await laptop.sync()).pushed).toBe(1);
  });
});
