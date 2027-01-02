import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { freePort, listenOwn, ownPortBlock, parsePortBlock, portBlocksOff, portBlocksScript, portBlocksStep, remoteChromePort, remotePortProbe } from "./portBlock.js";
import { applyPortBlocks } from "./hosts/portBlocks.js";
import { addUserRootScript, sharedHostSetupScript } from "./browser/sharedHost.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "port-blocks-")); dirs.push(d); return d; };

/** A free stretch of ports for a test, away from the ones a real shared machine gives out. */
async function stretch(size: number): Promise<{ first: number; last: number }> {
  for (let first = 21000; first < 27000; first += size) {
    const taken = await Promise.all(Array.from({ length: size }, (_, i) => new Promise<boolean>((resolve) => {
      const s = net.createServer().once("error", () => resolve(true));
      s.listen(first + i, "127.0.0.1", () => s.close(() => resolve(false)));
    })));
    if (!taken.includes(true)) return { first, last: first + size - 1 };
  }
  throw new Error("no free stretch");
}

describe("a user's own ports", () => {
  test("only their own line counts, and a line that is not one gives none", () => {
    const text = "ubuntu 28100 28199\ncam 28200 28299\nbad 99 5\n";
    expect(parsePortBlock(text, "cam")).toEqual({ first: 28200, last: 28299 });
    expect(parsePortBlock(text, "ca")).toBeNull();
    expect(parsePortBlock(text, "bad")).toBeNull();
    expect(ownPortBlock(path.join(tmp(), "none"), path.join(tmp(), "marker"))).toBeNull();
  });

  test("a port is picked inside the block, skips taken ones, and none is handed out past it", async () => {
    const block = await stretch(3);
    const servers = [net.createServer(), net.createServer(), net.createServer()];
    try {
      const ports = [];
      for (const s of servers) ports.push(await listenOwn(s, block));
      expect(ports.sort()).toEqual([block.first, block.first + 1, block.first + 2]);
      await expect(freePort(block)).rejects.toThrow("are in use");
    } finally {
      for (const s of servers) s.close();
    }
    expect(await freePort(block)).toBeGreaterThanOrEqual(block.first);
    expect(await freePort(null)).toBeGreaterThan(0);
  });
});

describe("the root script", () => {
  const run = (script: string, dir: string, users: string[], nft: boolean | "fail" = true) => {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.rmSync(path.join(bin, "nft"), { force: true });
    if (nft) fs.writeFileSync(path.join(bin, "nft"), `#!/bin/bash\ncat > ${dir}/rules\nexit ${nft === "fail" ? 1 : 0}\n`, { mode: 0o755 });
    // The stub stands in for the machine's own nft, wherever that would be found.
    const text = script.replace(/^export PATH=.*$/m, `export PATH=${bin}:/usr/bin:/bin`);
    return spawnSync("bash", ["-c", text, "port-blocks", ...users], { encoding: "utf-8" });
  };

  test("each user gets a block once, and the rules let in that user and root", () => {
    const dir = tmp();
    const file = path.join(dir, "blocks");
    const me = os.userInfo();
    expect(run(portBlocksScript(file, path.join(dir, "active")), dir, ["root", me.username, "no-such-user-here"]).status).toBe(0);
    const blocks = `root 28100 28199\n${me.username} 28200 28299\n`;
    expect(fs.readFileSync(file, "utf-8")).toBe(blocks);
    expect(fs.readFileSync(path.join(dir, "rules"), "utf-8")).toContain(`oifname "lo" tcp dport 28200-28299 tcp flags & (syn|ack) == syn meta skuid != { 0, ${me.uid} } reject`);
    // And nobody else answers on a port of the block.
    expect(fs.readFileSync(path.join(dir, "rules"), "utf-8")).toContain(`oifname "lo" tcp sport 28200-28299 tcp flags & (syn|ack) == (syn|ack) meta skuid != { 0, ${me.uid} } drop`);
    expect(run(portBlocksScript(file, path.join(dir, "active")), dir, [me.username]).status).toBe(0);
    expect(fs.readFileSync(file, "utf-8")).toBe(blocks);
  });

  test.skipIf(process.platform !== "linux")("local and remote Chrome require this boot's successful load for their UID", () => {
    const dir = tmp();
    const paths = [path.join(dir, "blocks"), path.join(dir, "shared"), path.join(dir, "active")] as const;
    const [file, marker, active] = paths;
    const script = portBlocksScript(file, active);
    const local = () => ownPortBlock(...paths);
    const remote = (port?: number) => remoteChromePort(spawnSync("sh", ["-c", remotePortProbe(...paths)], { encoding: "utf8" }).stdout.trim(), port);
    const users = [os.userInfo().username];
    expect(local()).toBeNull();
    expect(remote()).toBe(9222);
    fs.writeFileSync(marker, "");
    expect(local).toThrow("shared host");
    expect(() => remote(9222)).toThrow("shared host");
    expect(run(script, dir, users).status).toBe(0);
    expect(local()).toEqual({ first: 28100, last: 28199 });
    expect(remote()).toBe(28199);
    expect(remote(28101)).toBe(28101);
    expect(() => remote(9222)).toThrow("shared host");
    expect(run(script, dir, users, "fail").status).toBe(1);
    expect(fs.existsSync(file)).toBe(true);
    expect(local).toThrow("shared host");
    expect(() => remote()).toThrow("shared host");
    fs.writeFileSync(file, "no-such-user-here 32600 32699\n");
    expect(run(script, dir, users).status).toBe(4);
    expect(local).toThrow("shared host");
    expect(() => remote()).toThrow("shared host");
  });

  test("a machine with no nftables says so and does not stop the script around it", () => {
    const dir = tmp();
    if (fs.existsSync("/usr/bin/nft")) return;
    expect(run(portBlocksScript(path.join(dir, "blocks"), path.join(dir, "active")), dir, ["root"], false).status).toBe(3);
    expect(portBlocksOff("a\nPORT-BLOCKS-OFF: why\nADD-USER-ROOT-OK")).toBe("why");
    expect(portBlocksOff("ADD-USER-ROOT-OK")).toBeNull();
    expect(spawnSync("bash", ["-n"], { input: portBlocksStep("cam"), encoding: "utf-8" }).stderr).toBe("");
  });

  test("making a host shared and adding a person both set the blocks", () => {
    expect(sharedHostSetupScript()).toContain("port-blocks.sh");
    expect(addUserRootScript("cam")).toContain("port-blocks.sh cam");
  });
});

test("the admin's daemon sets them, a member's leaves them alone", async () => {
  const ran: string[] = [];
  const run = async (s: string) => { ran.push(s); return ran.length > 1 ? "PORT-BLOCKS-OFF: no nft\n" : "port-blocks: 2 users\n"; };
  expect(await applyPortBlocks({ marker: { admin: "ubuntu" }, user: "cam", run })).toBe(false);
  expect(await applyPortBlocks({ marker: null, user: "ubuntu", run })).toBe(false);
  expect(ran).toEqual([]);
  expect(await applyPortBlocks({ marker: { admin: "ubuntu" }, user: "ubuntu", run })).toBe(true);
  await expect(applyPortBlocks({ marker: { admin: "ubuntu" }, user: "ubuntu", run })).rejects.toThrow("no nft");
});
