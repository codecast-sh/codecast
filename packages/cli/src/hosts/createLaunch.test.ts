import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { CloudHost } from "../browser/cloudHost.js";

// The whole create command against a fake `aws` that finds no machine by name
// and answers the launch with `launchTime`: now for a new machine, earlier for
// one a repeated request (same client token) already made and somebody renamed.

setDefaultTimeout(60_000);
let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "create-launch-")); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

let n = 0;
async function create(launchTime: Date, registered: Partial<CloudHost>[] = []): Promise<{ host: CloudHost; launch: string }> {
  const home = path.join(dir, String(n++)), bin = path.join(home, ".local", "bin"), calls = path.join(home, "calls"), key = path.join(home, "key.pem");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(key, "");
  const answers = {
    images: { Images: [{ ImageId: "ami-1234", RootDeviceName: "/dev/sda1", Architecture: "x86_64", Tags: [{ Key: "managed-by", Value: "codecast" }], BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeSize: 300 } }] }] },
    launch: { Instances: [{ InstanceId: "i-abc", LaunchTime: launchTime.toISOString(), PublicIpAddress: "203.0.113.9" }] },
  };
  fs.writeFileSync(path.join(bin, "aws"), `#!/bin/sh
echo "$*" >> "${calls}"
case "$*" in
  *describe-images*) echo '${JSON.stringify(answers.images)}';;
  *run-instances*) echo '${JSON.stringify(answers.launch)}';;
  *) echo '{}';;
esac
`, { mode: 0o755 });
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", `
    const { Command } = await import("commander");
    const { registerHostCreateCommand } = await import(${JSON.stringify(path.join(import.meta.dir, "create.ts"))});
    const { readHosts, writeHosts } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../browser/cloudHost.ts"))});
    writeHosts(${JSON.stringify(registered)});
    const hosts = new Command("hosts");
    registerHostCreateCommand(hosts);
    await hosts.parseAsync(["create", "linux", "--no-provision", "--name", "w-1", "--image", "ami-1234", "--key", ${JSON.stringify(key)}, "--key-name", "k", "--subnet", "subnet-1234", "--security-group", "sg-1234"], { from: "user" });
    console.log("HOST " + JSON.stringify(readHosts().find((h) => h.id === "i-abc")));
  `], { cwd: import.meta.dir, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, CODECAST_DIR: path.join(home, ".codecast"), NODE_ENV: "test" } });
  return { host: JSON.parse(stdout.split("HOST ")[1]!), launch: fs.readFileSync(calls, "utf-8").split("\n").find((l) => l.includes("run-instances"))! };
}

test("a machine this command launched is on its first setup, with a disk as large as its image", async () => {
  const { host, launch } = await create(new Date());
  expect(host).toMatchObject({ setupUnfinished: true, firstSetup: true });
  expect(launch).toContain('"VolumeSize":300');
});

test("a launch AWS answers with a machine that was there before is not a first setup", async () => {
  const earlier = new Date(Date.now() - 3 * 3600_000);
  expect((await create(earlier)).host.firstSetup).toBeUndefined();
  const known = { id: "i-abc", provider: "aws" as const, region: "us-west-2", user: "ubuntu", keyPath: "/k", platform: "linux" as const };
  expect((await create(new Date(), [known])).host.firstSetup).toBeUndefined();
  expect((await create(earlier, [{ ...known, firstSetup: true }])).host.firstSetup).toBeUndefined();
});
