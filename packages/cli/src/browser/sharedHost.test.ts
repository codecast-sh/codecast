import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  addUserRootScript, addUserSelfScript, BASHRC_PATH_MARK, claudeFirstRunScript, enableUserDaemonScript,
  memberGitScript, removeUserRootScript, sharedHostMarkScript, sharedHostSetupScript, teammateSteps, unitRepointScript, USER_DAEMON_UNIT, userDaemonUnits,
} from "./sharedHost.js";
import { daemonUnitScript } from "./provisionLinux.js";
import { NEEDRESTART_EXCEPTION_CONF } from "./needrestartException.js";
import { SHARED_HOST_MARKER, SHARED_HOST_PUSH_GUARD, SHARED_HOST_REFUSAL, SHARED_HOST_REFUSED_STATUS } from "../remote/sharedHostGuard.js";
import { parseAgentAuthReceiverOutput } from "../remote/session-move.js";
import { agentCliInstallScript } from "./provisionAgents.js";
import { portBlocksStep } from "../portBlock.js";
import { nodeInstallSnippet } from "../cloud/hostTools.js";
import { hostReleaseScript } from "../hosts/installRelease.js";

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });
function tempHome(): string {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "shared-host-home-"));
  homes.push(h);
  return h;
}
function bash(script: string, env: Record<string, string> = {}, input?: string) {
  return spawnSync("bash", ["-c", script], { encoding: "utf-8", env: { ...process.env, ...env }, input });
}
/** `bash -n`: the script parses. Every generator here ships to a host that runs it unseen. */
function parses(script: string): string {
  return spawnSync("bash", ["-n"], { input: script, encoding: "utf-8" }).stderr;
}

describe("generated scripts", () => {
  const all: Array<[string, string]> = [
    ["shared host mark", sharedHostMarkScript()],
    ["shared host setup", sharedHostSetupScript()],
    ["add user (root, github)", addUserRootScript("cam", "pat417")],
    ["add user (root, no github)", addUserRootScript("cam")],
    ["add user (root, team join)", addUserRootScript("cam", "pat417", { lenientKeys: true, owner: "jh7abc123" })],
    ["add user (self)", addUserSelfScript({ claude: "2.1.301", codex: "0.150.0" })],
    ["enable daemon", enableUserDaemonScript("cam")],
    ["owner daemon unit (shared)", daemonUnitScript({ shared: true })],
  ];
  for (const [name, script] of all) {
    test(`${name} parses and leaves no template placeholder`, () => {
      expect(parses(script)).toBe("");
      expect(script.replaceAll("${CODECAST_DIR:-", "")).not.toContain("${"); // the shell's own default (agyUpdates.ts)
      expect(script).not.toContain("undefined");
    });
  }

  test("names that would reach a shell or a unit name are refused", () => {
    for (const bad of ["Cam", "cam;rm -rf /", "../root", "", "a".repeat(33)]) {
      expect(() => addUserRootScript(bad)).toThrow();
      expect(() => enableUserDaemonScript(bad)).toThrow();
    }
    expect(() => addUserRootScript("cam", "x;curl evil")).toThrow();
  });
});

describe("per-user daemon units", () => {
  const { service, path: pathUnit } = userDaemonUnits();

  test("a peer daemon: never a remote device, its own Claude token, its own cast", () => {
    expect(service).not.toContain("CODECAST_REMOTE_DEVICE");
    expect(service).toContain("User=%i");
    expect(service).toContain("EnvironmentFile=-/home/%i/.codecast/claude.env");
    expect(service).toContain("ExecStart=/home/%i/.local/bin/cast _daemon");
    expect(service).toContain("KillMode=process");
    expect(service).toContain("Environment=CODECAST_CLOUD=1");
  });

  test("its own tools come before anything shared on PATH", () => {
    const line = service.split("\n").find((l) => l.startsWith("Environment=PATH="))!;
    const dirs = line.slice("Environment=PATH=".length).split(":");
    expect(dirs.indexOf("/home/%i/.local/bin")).toBe(0);
    expect(dirs.indexOf("/home/%i/.bun/bin")).toBeLessThan(dirs.indexOf("/usr/local/bin"));
  });

  test("the person starts and stops their own daemon with a file they own: the path unit starts on it, the service will not run without it", () => {
    expect(pathUnit).toContain("PathExists=/home/%i/.codecast/daemon.wanted");
    expect(pathUnit).toContain("Unit=codecast-daemon-user@%i.service");
    // ExecCondition, not Condition=: systemd skips a Condition= on a Restart= start, and the daemon came back after `cast stop` (e2e 2026-10-23).
    expect(userDaemonUnits().service).toContain("ExecCondition=/usr/bin/test -e /home/%i/.codecast/daemon.wanted");
  });

  test("setup gives everyone already signed in the wanted file, so the new units keep their daemons", () => {
    expect(sharedHostSetupScript()).toContain('for cfg in /home/*/.codecast/config.json');
  });

  test("setup installs both units and the marker, naming its user the admin", () => {
    const s = sharedHostSetupScript();
    expect(s).toContain(`sudo touch ${SHARED_HOST_MARKER}`);
    expect(s).toContain('echo "admin=$(id -un)"');
    expect(s).toContain("/etc/systemd/system/codecast-daemon-user@.service");
    expect(s).toContain("/etc/systemd/system/codecast-daemon-user@.path");
  });

  test("enabling arms the path unit, not the service, so a user who has not signed in is not crash-looped", () => {
    expect(enableUserDaemonScript("cam")).toContain("systemctl enable --now codecast-daemon-user@cam.path");
  });
});

describe("the owner's daemon unit", () => {
  test("shared: a peer with its own token and tools, and the remote-device marker removed", () => {
    const s = daemonUnitScript({ shared: true });
    expect(s).not.toContain("CODECAST_REMOTE_DEVICE");
    expect(s).toContain("rm -f /home/ubuntu/.codecast/remote-device");
    expect(s).toContain("EnvironmentFile=-/home/ubuntu/.codecast/claude.env");
    expect(s).toContain("ExecStart=/home/ubuntu/.local/bin/cast _daemon");
    expect(s).toContain("systemctl disable --now codecast-daemon-user@ubuntu.path codecast-daemon-user@ubuntu.service");
  });

  test("needrestart leaves the owner's daemon and every person's alone, and nothing else", () => {
    expect(daemonUnitScript({ shared: true })).toContain("$nrconf{override_rc}");
    const names = {
      "codecast-daemon.service": true, [`${USER_DAEMON_UNIT}cam.service`]: true, [`${USER_DAEMON_UNIT}ada-l.service`]: true,
      "codecast-daemon-user.service": false, "codecast-daemon.timer": false, [`${USER_DAEMON_UNIT}cam.path`]: false, "my-codecast-daemon.service": false,
      "codecast-daemon2.service": false, "codecast-daemonXservice": false, "codecast-port-blocks.service": false, "cron.service": false, "ssh.service": false,
    };
    // Loaded and matched the way needrestart 3.6 does it: each conf.d file evaluated, then the keys as patterns.
    const perl = `use strict; our %nrconf = (override_rc => {}); eval do { local $/; <STDIN> }; die $@ if $@;
      for my $rc (@ARGV) { my $restart = 1; for my $re (keys %{$nrconf{override_rc}}) { next unless $rc =~ /$re/; $restart = $nrconf{override_rc}->{$re}; last; } print "$rc $restart\n"; }`;
    const r = spawnSync("perl", ["-e", perl, ...Object.keys(names)], { input: NEEDRESTART_EXCEPTION_CONF, encoding: "utf-8" });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim().split("\n")).toEqual(Object.entries(names).map(([name, left]) => `${name} ${left ? 0 : 1}`));
  });

  test("not shared: unchanged, a remote device", () => {
    const s = daemonUnitScript();
    expect(s).toContain("Environment=CODECAST_REMOTE_DEVICE=1");
    expect(s).toContain(": > /home/ubuntu/.codecast/remote-device");
    expect(s).toContain("ExecStart=/usr/local/bin/cast _daemon");
    expect(s).not.toContain("claude.env");
  });
});

describe("binaries outside private homes", () => {
  test("setup removes exactly the /usr/local/bin links that point into a home", () => {
    const loop = sharedHostSetupScript().match(/for l in \/usr\/local\/bin\/\*; do[\s\S]*?\ndone/)![0];
    const bin = tempHome();
    fs.symlinkSync("/home/ubuntu/.local/bin/claude", path.join(bin, "claude"));
    fs.symlinkSync("/home/ubuntu/.bun/bin/bun", path.join(bin, "bun"));
    fs.symlinkSync("/opt/node-22/bin/node", path.join(bin, "node"));
    fs.writeFileSync(path.join(bin, "cast"), "#!/bin/sh\n");
    const r = bash(loop.replaceAll("/usr/local/bin", bin).replaceAll("sudo ", ""));
    expect(r.status).toBe(0);
    expect(fs.readdirSync(bin).sort()).toEqual(["cast", "node"]);
  });

  // union-team-armen (ct-112580): provisioned as a plain host, then registered as a team machine. The sweep
  // removed /usr/local/bin/cast while the admin daemon ran from it; the forced update's restart on Dec 8
  // then failed every start with 203/EXEC for 8 days.
  function plainHostBox() {
    const root = tempHome();
    const dirs = { bin: path.join(root, "bin"), units: path.join(root, "units"), home: path.join(root, "home") };
    for (const d of [dirs.bin, dirs.units, `${dirs.home}/ubuntu/.local/bin`]) fs.mkdirSync(d, { recursive: true });
    const real = `${dirs.home}/ubuntu/.local/bin/cast`;
    fs.writeFileSync(real, "#!/bin/sh\n", { mode: 0o755 });
    fs.symlinkSync(real, path.join(dirs.bin, "cast"));
    const unit = daemonUnitScript().match(/<<'UNIT'\n([\s\S]*?)UNIT\n/)![1].replaceAll("/usr/local/bin", dirs.bin);
    const unitPath = path.join(dirs.units, "codecast-daemon.service");
    fs.writeFileSync(unitPath, unit);
    const sweep = sharedHostSetupScript().match(/for l in \/usr\/local\/bin\/\*; do[\s\S]*?\ndone/)![0]
      .replaceAll("/usr/local/bin", dirs.bin).replaceAll("/home/*", `${dirs.home}/*`).replaceAll("sudo ", "");
    const repoint = unitRepointScript(dirs).replaceAll("sudo ", "");
    const execStart = () => fs.readFileSync(unitPath, "utf-8").match(/^ExecStart=(\S+)/m)![1];
    return { dirs, real, sweep, repoint, execStart };
  }

  test("the link sweep alone leaves a plain host's daemon unit starting a binary that is gone", () => {
    const box = plainHostBox();
    expect(bash(box.sweep).status).toBe(0);
    expect(fs.existsSync(box.execStart())).toBe(false);
  });

  test("setup points the daemon unit at the binary its link named before removing the link", () => {
    const box = plainHostBox();
    expect(sharedHostSetupScript().indexOf(unitRepointScript())).toBeLessThan(sharedHostSetupScript().indexOf("for l in /usr/local/bin/*"));
    const r = bash(`set -euo pipefail\n${box.repoint}\n${box.sweep}\necho "[$repointed]"`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("[ codecast-daemon.service]");
    expect(fs.existsSync(path.join(box.dirs.bin, "cast"))).toBe(false);
    expect(box.execStart()).toBe(box.real);
    expect(fs.readFileSync(path.join(box.dirs.units, "codecast-daemon.service"), "utf-8")).toContain(`ExecStart=${box.real} _daemon`);
  });

  test("running setup again repairs a unit an earlier sweep already broke", () => {
    const box = plainHostBox();
    bash(box.sweep);
    const r = bash(`set -euo pipefail\n${box.repoint}\necho "[$repointed]"`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("[ codecast-daemon.service]");
    expect(box.execStart()).toBe(box.real);
    // Idempotent: nothing left to repoint, and the per-user template (User=%i) is never touched.
    fs.writeFileSync(path.join(box.dirs.units, "codecast-daemon-user@.service"), userDaemonUnits().service);
    expect(bash(`set -euo pipefail\n${box.repoint}\necho "[$repointed]"`).stdout.trim()).toBe("[]");
  });

  test("setup starts a repointed unit only when it is enabled and down", () => {
    const s = sharedHostSetupScript();
    expect(s).toMatch(/for n in \$repointed; do\n  if systemctl is-enabled --quiet "\$n" && ! systemctl is-active --quiet "\$n"; then/);
    expect(s.indexOf("for n in $repointed")).toBeGreaterThan(s.indexOf("sudo systemctl daemon-reload"));
  });

  test("every step that links a tool into /usr/local/bin first checks the host is not shared", () => {
    const guard = `[ ! -e ${SHARED_HOST_MARKER} ]`;
    for (const script of [agentCliInstallScript({}), nodeInstallSnippet(22), hostReleaseScript("linux")]) {
      const linking = script.split("\n").filter((l) => /sudo (-n )?ln -sf/.test(l));
      expect(linking.length).toBeGreaterThan(0);
      for (const line of linking) expect(line.includes(guard) || script.includes(`if ${guard}; then sudo ln -sf`)).toBe(true);
    }
  });

  test("converting a host keeps the admin's own Claude login: their home is theirs alone", () => {
    expect(sharedHostSetupScript()).not.toContain(".credentials.json");
  });

  test("a member runs the box's own cast bundle when it has one, on their own bun", () => {
    const s = addUserSelfScript({});
    expect(s).toContain("if [ -f /usr/local/lib/codecast/index.js ]");
    expect(s).toContain(`CODECAST_CALLER_CWD="$PWD" exec "$HOME/.bun/bin/bun" --no-env-file --cwd '/usr/local/lib/codecast' '/usr/local/lib/codecast/index.js' "$@"`);
  });

  test("a new user's installs run with their own PATH, so a tool linked for the owner is never taken as theirs", () => {
    const s = addUserSelfScript({});
    const paths = s.split("\n").filter((l) => l.startsWith("export PATH="));
    // The release install runs in its own subshell; every other PATH leaves /usr/local/bin out.
    const release = s.slice(s.indexOf("(\n"), s.indexOf("\n)") + 2);
    for (const p of paths.filter((l) => !release.includes(l))) expect(p).not.toContain("/usr/local/bin");
    expect(s).toContain('[ -x "$HOME/.bun/bin/bun" ]');
  });

  test("the user's cast comes from the published release, without system links", () => {
    const s = addUserSelfScript({});
    expect(s).toContain("https://dl.codecast.sh/latest.json");
    expect(s).not.toContain("sudo ln -sf");
  });
});

describe("the PATH line in ~/.bashrc", () => {
  const block = sharedHostSetupScript().match(/if ! grep -qF[\s\S]*?\nfi/)![0];

  test("goes above Ubuntu's interactive guard, once", () => {
    const home = tempHome();
    const original = "# ~/.bashrc\ncase $- in\n    *i*) ;;\n      *) return;;\nesac\nalias ll='ls -l'\n";
    fs.writeFileSync(path.join(home, ".bashrc"), original);
    expect(bash(block, { HOME: home }).status).toBe(0);
    expect(bash(block, { HOME: home }).status).toBe(0);
    const rc = fs.readFileSync(path.join(home, ".bashrc"), "utf-8");
    expect(rc.split(BASHRC_PATH_MARK).length).toBe(2);
    expect(rc.indexOf(BASHRC_PATH_MARK)).toBe(0);
    expect(rc.endsWith(original)).toBe(true);
  });

  test("a non-interactive shell reading it gets the user's own tools first", () => {
    const home = tempHome();
    fs.writeFileSync(path.join(home, ".bashrc"), "case $- in *i*) ;; *) return;; esac\n");
    bash(block, { HOME: home });
    const r = bash(`. "$HOME/.bashrc"; echo "$PATH"`, { HOME: home, PATH: "/usr/bin:/bin" });
    expect(r.stdout.trim().split(":").slice(0, 2)).toEqual([`${home}/.local/bin`, `${home}/.bun/bin`]);
  });
});

describe("claude's first-run screens", () => {
  test("answered for a fresh user, with HOME trusted and the bypass consent in settings.json", () => {
    const home = tempHome();
    const r = bash(claudeFirstRunScript(), { HOME: home });
    expect(r.stdout).toContain("claude-first-run=ok");
    const state = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf-8"));
    expect(state.hasCompletedOnboarding).toBe(true);
    expect(state.hasSeenAutoDefaultNudge).toBe(true);
    expect(state.theme).toBe("dark");
    expect(state.projects[home].hasTrustDialogAccepted).toBe(true);
    const settings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf-8"));
    expect(settings.skipDangerousModePermissionPrompt).toBe(true);
    expect((fs.statSync(path.join(home, ".claude.json")).mode & 0o777).toString(8)).toBe("600");
  });

  test("a re-run keeps what the user already set", () => {
    const home = tempHome();
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ theme: "light", userID: "u1", projects: { "/x": { allowedTools: ["Bash"] } } }));
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus" }));
    bash(claudeFirstRunScript(), { HOME: home });
    const state = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf-8"));
    expect(state.theme).toBe("light");
    expect(state.userID).toBe("u1");
    expect(state.projects["/x"]).toEqual({ allowedTools: ["Bash"] });
    const settings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf-8"));
    expect(settings).toEqual({ model: "opus", skipDangerousModePermissionPrompt: true });
  });
});

describe("no laptop logins reach a shared host", () => {
  test("the push guard drains stdin, says why and exits 4 when the marker exists", () => {
    const dir = tempHome();
    const marker = path.join(dir, "shared-host");
    const guard = SHARED_HOST_PUSH_GUARD.replaceAll(SHARED_HOST_MARKER, marker);
    const target = path.join(dir, "credentials.json");
    const cmd = `${guard}cat > ${target}`;
    expect(bash(cmd, {}, "secret").status).toBe(0);
    expect(fs.readFileSync(target, "utf-8")).toBe("secret");
    fs.rmSync(target);
    fs.writeFileSync(marker, "");
    const r = bash(cmd, {}, "secret");
    expect(r.status).toBe(SHARED_HOST_REFUSED_STATUS);
    expect(r.stderr).toContain(SHARED_HOST_REFUSAL);
    expect(fs.existsSync(target)).toBe(false);
    // Another user is the admin: still refused.
    fs.writeFileSync(marker, "key=abc\nadmin=someone-else\n");
    expect(bash(cmd, {}, "secret").status).toBe(SHARED_HOST_REFUSED_STATUS);
  });

  test("the admin's own logins go through: the box's only sudoer is the one home nobody else reads", () => {
    const dir = tempHome();
    const marker = path.join(dir, "shared-host");
    fs.writeFileSync(marker, `key=abc\nadmin=${os.userInfo().username}\nteam=t1\n`);
    const target = path.join(dir, "credentials.json");
    const r = bash(`${SHARED_HOST_PUSH_GUARD.replaceAll(SHARED_HOST_MARKER, marker)}cat > ${target}`, {}, "secret");
    expect(r.status).toBe(0);
    expect(fs.readFileSync(target, "utf-8")).toBe("secret");
  });

  test("the agent auth receiver's refusal reads as the shared-host reason", () => {
    expect(parseAgentAuthReceiverOutput("", SHARED_HOST_REFUSED_STATUS, SHARED_HOST_REFUSAL)).toEqual({ pushed: false, kept: [], reason: SHARED_HOST_REFUSAL });
  });
});

describe("the steps a person runs", () => {
  test("their own Claude token into the file their daemon reads, then their own codecast login", () => {
    const steps = teammateSteps("cam", "1.2.3.4");
    expect(steps[0]).toBe("ssh cam@1.2.3.4");
    expect(steps.join("\n")).toContain("claude setup-token");
    expect(steps.join("\n")).toContain("~/.codecast/claude.env");
    expect(steps.at(-1)).toMatch(/^cast login /);
  });

  test("the token step writes a 0600 env file the unit can read", () => {
    const home = tempHome();
    fs.mkdirSync(path.join(home, ".codecast"));
    const write = teammateSteps("cam", "h")[2].replace(/^read -rsp 'Claude token: ' t && /, 't=$(cat) && ');
    expect(bash(write, { HOME: home }, "sk-ant-oat01-abc").status).toBe(0);
    const file = path.join(home, ".codecast", "claude.env");
    expect(fs.readFileSync(file, "utf-8")).toBe("CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-abc\n");
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe("600");
  });
});

describe("joining and leaving", () => {
  test("a join from the web tolerates a GitHub account with no keys, and adds the joining laptop's key", () => {
    const s = addUserRootScript("dev", "dev", { pubkey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc dev@laptop", lenientKeys: true });
    expect(s).not.toContain("has no public ssh keys");
    expect(s).toContain("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc dev@laptop");
    expect(parses(s)).toBe("");
    expect(() => addUserRootScript("dev", undefined, { pubkey: "x'; rm -rf /" })).toThrow("not an ssh public key");
  });

  // F28: a join adopts an existing Linux account only when it was made for
  // the same codecast account; a removed member's kept home, a hand-made
  // account or an administrator is someone else's.
  describe("an existing account on a team join", () => {
    const run = (opts: { exists: boolean; record?: string; config?: string; groups?: string }) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "join-owner-"));
      const members = path.join(dir, "members");
      const home = path.join(dir, "home");
      fs.mkdirSync(path.join(home, "cam", ".codecast"), { recursive: true });
      if (opts.record) { fs.mkdirSync(members, { recursive: true }); fs.writeFileSync(path.join(members, "cam"), opts.record + "\n"); }
      if (opts.config) fs.writeFileSync(path.join(home, "cam", ".codecast", "config.json"), opts.config);
      const marker = path.join(dir, "shared");
      fs.writeFileSync(marker, "");
      const script = addUserRootScript("cam", undefined, { owner: "jhme" })
        // The machine-wide ports are portBlock.test.ts's; the stand-in sudo below would set them for real under root.
        .replace(portBlocksStep("cam"), "")
        .replaceAll("/etc/codecast/members", members)
        .replaceAll("/home/", home + "/")
        .replaceAll(SHARED_HOST_MARKER, marker);
      const shims = `sudo() { case "$1" in adduser|usermod|install) echo "$*" >> ${dir}/ran; return 0;; *) "$@";; esac; }
id() { case "$1" in -u) ${opts.exists ? "return 0" : "return 1"};; -nG) echo "${opts.groups ?? "cam"}";; esac; }
getent() { echo "cam:x:1001:1001::${home}/cam:/bin/bash"; }
`;
      const res = spawnSync("bash", ["-c", shims + script.replace("set -euo pipefail", "set -euo pipefail\nmkdir -p " + members)], { encoding: "utf-8" });
      const record = fs.existsSync(path.join(members, "cam")) ? fs.readFileSync(path.join(members, "cam"), "utf-8").trim() : null;
      const ran = fs.existsSync(path.join(dir, "ran")) ? fs.readFileSync(path.join(dir, "ran"), "utf-8") : "";
      return { ok: res.stdout.includes("ADD-USER-ROOT-OK"), stderr: res.stderr, record, ran };
    };

    test("a new account is created and recorded as this member's", () => {
      const r = run({ exists: false });
      expect(r.ok).toBe(true);
      expect(r.ran).toContain("adduser");
      expect(r.record).toBe("jhme");
    });
    test("their own account, by record or by their own sign-in, is kept", () => {
      expect(run({ exists: true, record: "jhme" }).ok).toBe(true);
      const legacy = run({ exists: true, config: '{ "user_id": "jhme", "auth_token": "x" }' });
      expect(legacy.ok).toBe(true);
      expect(legacy.record).toBe("jhme");
    });
    test("someone else's account is refused and not unlocked", () => {
      for (const r of [run({ exists: true, record: "jhother" }), run({ exists: true }), run({ exists: true, config: '{"user_id":"jhother"}' })]) {
        expect(r.ok).toBe(false);
        expect(r.stderr).toContain("belongs to someone else");
        expect(r.ran).not.toContain("usermod");
      }
    });
    test("an administrator account is refused even when recorded", () => {
      const r = run({ exists: true, record: "jhme", groups: "cam sudo" });
      expect(r.ok).toBe(false);
      expect(r.stderr).toContain("administrator");
    });
  });

  test("a removal stops and disables their daemon and locks the login, and keeps their home", () => {
    const s = removeUserRootScript("dev");
    expect(s).toContain("rm -f /home/dev/.codecast/daemon.wanted");
    expect(s).toContain("systemctl disable --now codecast-daemon-user@dev.path");
    expect(s).toContain("usermod -L -e 1 dev");
    expect(s).not.toMatch(/userdel|rm -rf \/home/);
    expect(parses(s)).toBe("");
  });

  test("the marker step writes admin= once and keeps a registered machine's other lines", () => {
    const dir = tempHome();
    const marker = path.join(dir, "shared-host");
    fs.writeFileSync(marker, "key=k1\nteam=t1\n");
    const script = sharedHostMarkScript().replaceAll(SHARED_HOST_MARKER, marker).replace("sudo install -d -m 755 /etc/codecast", ":")
      .replaceAll("sudo ", "").replace(/^if ! grep -qF[\s\S]*?^fi$/m, ":");
    expect(bash(script, { HOME: dir }).status).toBe(0);
    expect(bash(script, { HOME: dir }).status).toBe(0);
    expect(fs.readFileSync(marker, "utf-8").split("\n").filter(Boolean).sort()).toEqual([`admin=${os.userInfo().username}`, "key=k1", "team=t1"]);
  });
});

describe("memberGitScript", () => {
  // Run the way the join runs it: the whole script on stdin of `bash -s`.
  const run = (home: string, identity = { name: "Ada Member", email: "ada@example.com" }) => {
    const bin = path.join(home, ".local", "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "cast"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    return spawnSync("bash", ["-s"], {
      input: memberGitScript("armen", identity),
      encoding: "utf-8",
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, GIT_CONFIG_NOSYSTEM: "1" },
      timeout: 60_000,
    });
  };
  const git = (home: string, ...args: string[]) =>
    spawnSync("git", ["config", "--global", ...args], { encoding: "utf-8", env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" } }).stdout.trim();

  test("routes GitHub https through cast git-credential, with the member's identity, and runs to the end", () => {
    const home = tempHome();
    const r = run(home);
    expect(r.status).toBe(0);
    // The JSON line is hostGitScript's last output: it ran whole, not cut off at its own `exec </dev/null`.
    expect(r.stdout).toContain('"v":1');
    // ssh origins stay ssh, so a granted device key keeps working for repositories outside the App.
    expect(git(home, "--get-all", "url.https://github.com/.insteadOf")).toBe("");
    expect(git(home, "--get-all", "credential.https://github.com.helper")).toMatch(/cast git-credential$/);
    expect(git(home, "--get", "credential.https://github.com.useHttpPath")).toBe("true");
    expect(git(home, "--get", "user.name")).toBe("Ada Member");
    expect(git(home, "--get", "user.email")).toBe("ada@example.com");
  }, 120_000);

  test("a second run stacks nothing", () => {
    const home = tempHome();
    expect(run(home).status).toBe(0);
    expect(run(home).status).toBe(0);
    expect(git(home, "--get-all", "credential.https://github.com.helper").split("\n")).toHaveLength(1);
  }, 120_000);

  test("refuses a name that is not a Linux user", () => {
    expect(() => memberGitScript("bad;name", {})).toThrow();
  });
});
