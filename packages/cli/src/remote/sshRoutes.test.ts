/**
 * Every program codecast hands a control socket to, run for real against an sshd of the test's own, under a state
 * folder whose path has a space in it. ssh splits an option's value at a space, and rsync and git put a shell-like
 * reading of their own in between, so a path that looks right in one can still be cut in another.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { closeHostTunnel, ensureHostTunnel } from "../browser/liveView.js";
import { scpTo } from "../browser/remote.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { ssh, sshBase, sshControlPath, sshDestination, sshIdentity, sshShell, type RemoteHost } from "./session-move.js";

// `sshd -i` serves one connection on stdin and stdout: no port, nothing to stop.
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ssh-routes-")));
const at = (name: string) => path.join(dir, name);
const host: RemoteHost = { address: "cast-test.invalid", user: os.userInfo().username, keyPath: at("key"), remoteBaseDir: dir, homeDir: dir, proxyCommand: `/usr/sbin/sshd -i -f ${at("sshd_config")}` };

function serves(): boolean {
  if (!fs.existsSync("/usr/sbin/sshd")) return false;
  for (const key of ["key", "host_key"]) spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", at(key)]);
  fs.writeFileSync(at("sshd_config"), [`HostKey ${at("host_key")}`, `AuthorizedKeysFile ${at("key.pub")}`, "StrictModes no", "UsePAM no", "PidFile none", "Subsystem sftp internal-sftp", ""].join("\n"));
  // Without a control socket, so what a machine cannot do is never taken for what this file is about.
  return spawnSync("ssh", [...sshIdentity(host), "-o", "BatchMode=yes", "-o", "ControlPath=none", sshDestination(host), "true"], { timeout: 20_000 }).status === 0;
}
const canServe = serves();

describe.skipIf(!canServe)("a state folder with a space in its path", () => {
  let state: IsolatedCodecastDir;
  let agent: string | undefined;
  beforeAll(() => {
    agent = process.env.SSH_AUTH_SOCK;
    delete process.env.SSH_AUTH_SOCK;
    state = isolateCodecastDir("a b-");
    fs.writeFileSync(at("file"), "carried");
  });
  afterAll(() => {
    spawnSync("ssh", [...sshBase(host), "-O", "exit", sshDestination(host)], { stdio: "ignore" });
    if (agent !== undefined) process.env.SSH_AUTH_SOCK = agent;
    state.restore();
  });

  test("ssh runs a command, and leaves its shared connection at that path", () => {
    expect(sshControlPath(host)).toContain(" ");
    expect(ssh(host, "echo reached").trim()).toBe("reached");
    expect(fs.statSync(sshControlPath(host)).isSocket()).toBe(true);
  }, 30_000);

  test("rsync copies a file", () => {
    execFileSync("rsync", ["-az", "-e", sshShell(sshBase(host)), at("file"), `${sshDestination(host)}:${at("by-rsync")}`], { stdio: "pipe" });
    expect(fs.readFileSync(at("by-rsync"), "utf-8")).toBe("carried");
  }, 30_000);

  test("scp copies a file, with the arguments of a move and with those of the browser", () => {
    execFileSync("scp", [...sshBase(host), at("file"), `${sshDestination(host)}:${at("by-scp")}`], { stdio: "pipe" });
    expect(fs.readFileSync(at("by-scp"), "utf-8")).toBe("carried");
    scpTo(host, at("file"), at("by-browser"));
    expect(fs.readFileSync(at("by-browser"), "utf-8")).toBe("carried");
  }, 30_000);

  test("git reads a repository", () => {
    execFileSync("git", ["init", "-q", at("repo")]);
    execFileSync("git", ["-C", at("repo"), "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one"]);
    const refs = execFileSync("git", ["ls-remote", `${sshDestination(host)}:${at("repo")}`], { encoding: "utf-8", stdio: "pipe", env: { ...process.env, GIT_SSH_COMMAND: sshShell(sshBase(host)) } });
    expect(refs).toContain("HEAD");
  }, 30_000);

  test("a tunnel opens, is found again, and closes", async () => {
    const service = net.createServer((socket) => socket.end()).listen(0, "127.0.0.1");
    await new Promise((resolve) => service.once("listening", resolve));
    const port = (service.address() as net.AddressInfo).port;
    try {
      const first = await ensureHostTunnel(host, "test", [port]);
      expect(await ensureHostTunnel(host, "test", [port])).toEqual({ localPorts: first.localPorts });
      expect(closeHostTunnel(host, "test")).toBe(true);
    } finally {
      closeHostTunnel(host, "test");
      service.close();
    }
  }, 60_000);
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
