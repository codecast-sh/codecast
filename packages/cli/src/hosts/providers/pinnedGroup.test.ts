import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

// The real AWS provider against an `aws` binary that answers from a file and
// logs every call, so each case shows which firewall writes would have gone out.

const HOST = { id: "i-0abc", provider: "aws", region: "us-west-2", platform: "linux", user: "ubuntu", keyPath: "/k" };
const PIN = { Key: "codecast:ssh", Value: "pinned" };
const ssh = (...ranges: object[]) => ({ IpProtocol: "tcp", FromPort: 22, ToPort: 22, IpRanges: ranges });
const REFUSED = "An error occurred (UnauthorizedOperation) when calling the DescribeSecurityGroups operation: You are not authorized";

let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinned-group-")); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

let n = 0;
async function connect(group: object | "refused", host: object = HOST): Promise<{ writes: string[]; said: string[]; timeout: string }> {
  const home = path.join(dir, String(n++));
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(home, "calls");
  fs.writeFileSync(log, "");
  fs.writeFileSync(path.join(home, "sg.json"), JSON.stringify({ SecurityGroups: [group] }));
  const read = group === "refused" ? `echo "${REFUSED}" >&2; exit 254` : `cat "${path.join(home, "sg.json")}"`;
  fs.writeFileSync(path.join(bin, "aws"), `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  *describe-instances*) echo '{"Reservations":[{"Instances":[{"State":{"Name":"running"},"PublicIpAddress":"203.0.113.9","SecurityGroups":[{"GroupId":"sg-1"}]}]}]}';;
  *describe-security-groups*) ${read};;
  *) echo '{}';;
esac
`, { mode: 0o755 });
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", `
    import { awsProvider } from ${JSON.stringify(path.resolve(import.meta.dir, "aws.ts"))};
    import { neverAcceptedSsh } from ${JSON.stringify(path.resolve(import.meta.dir, "../../browser/cloudHost.ts"))};
    const host = ${JSON.stringify(host)};
    const said = [];
    await awsProvider.start(host, { onProgress: (m) => said.push(m), onPhase: () => {} });
    console.log(JSON.stringify({ said, timeout: (await neverAcceptedSsh(host, "203.0.113.9", false)).message }));
  `], { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` }, timeout: 30_000 });
  const writes = fs.readFileSync(log, "utf-8").split("\n").filter((l) => /security-group-ingress/.test(l));
  return { writes, ...JSON.parse(stdout.trim().split("\n").pop()!) };
}

describe("a security group tagged codecast:ssh=pinned", () => {
  test("keeps its rules, a rule codecast once added included", async () => {
    const r = await connect({ GroupId: "sg-1", Tags: [PIN], IpPermissions: [ssh({ CidrIp: "198.51.100.7/32", Description: "codecast-auto" })] });
    expect(r.writes).toEqual([]);
    expect(r.said).toEqual([]);
  });

  test("an SSH timeout names the pin, the address it admits and how to change that one rule", async () => {
    const r = await connect({ GroupId: "sg-1", Tags: [PIN], IpPermissions: [ssh({ CidrIp: "198.51.100.7/32" })] }, { ...HOST, profile: "work" });
    const [first] = r.timeout.split("\n");
    expect(first).toContain("i-0abc is running but never accepted SSH at 203.0.113.9; its security group");
    expect(first).toContain("sg-1 is pinned");
    expect(first).toContain("only from 198.51.100.7/32");
    expect(r.timeout).toContain("aws ec2 authorize-security-group-ingress --group-id sg-1 --protocol tcp --port 22 --cidr <this machine's address>/32 --region us-west-2 --profile work");
    expect(r.timeout).toContain("aws ec2 revoke-security-group-ingress --group-id sg-1 --protocol tcp --port 22 --cidr 198.51.100.7/32 --region us-west-2 --profile work");
    expect(r.timeout).not.toContain("0.0.0.0/0");
    expect(r.writes).toEqual([]);
  });

  test("with no SSH rule at all, the timeout says it admits no address", async () => {
    const r = await connect({ GroupId: "sg-1", Tags: [PIN], IpPermissions: [] });
    expect(r.timeout).toContain("from no address");
    expect(r.timeout).not.toContain("revoke-security-group-ingress");
    expect(r.writes).toEqual([]);
  });
});

describe("a group without the pin", () => {
  test("is opened to key-only SSH from anywhere and loses codecast's old /32s, as before", async () => {
    for (const Tags of [undefined, [], [{ Key: "codecast:ssh", Value: "open" }], [{ Key: "Name", Value: "pinned" }]]) {
      const r = await connect({ GroupId: "sg-1", Tags, IpPermissions: [ssh({ CidrIp: "198.51.100.7/32", Description: "codecast-auto" }, { CidrIp: "192.0.2.1/32" })] });
      expect(r.writes).toHaveLength(2);
      expect(r.writes[0]).toContain("authorize-security-group-ingress --group-id sg-1");
      expect(r.writes[0]).toContain("0.0.0.0/0");
      expect(r.writes[1]).toContain("revoke-security-group-ingress --group-id sg-1");
      expect(r.writes[1]).toContain("198.51.100.7/32");
      expect(r.writes[1]).not.toContain("192.0.2.1/32");
      expect(r.timeout).toBe("i-0abc is running but never accepted SSH at 203.0.113.9");
    }
  });
});

describe("a group AWS will not describe", () => {
  test("keeps its rules, and both the connection and a timeout say why", async () => {
    const r = await connect("refused");
    expect(r.writes).toEqual([]);
    expect(r.said).toHaveLength(1);
    expect(r.said[0]).toContain("left the SSH rules of sg-1 alone");
    expect(r.said[0]).toContain("UnauthorizedOperation");
    expect(r.timeout).toContain("could not read the SSH rules of sg-1");
    expect(r.timeout).toContain("UnauthorizedOperation");
  });
});
