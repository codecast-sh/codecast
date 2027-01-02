// ota.sh signs eas in the same way on every machine that sends: EXPO_TOKEN, else the Vault's
// expo-publish-token (named by its short id), else the machine's own eas login, and says which machine lacked all three.
// Runs the real script against a throwaway origin, with eas, cast and bun stubbed.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OTA = path.join(import.meta.dir, 'ota.sh');
// Each case runs real git (init, clone, push, worktree) and bash: about 1.3s on a laptop, past
// bun's 5s default on a loaded CI runner.
const SLOW_MS = 30_000;
let dir: string;
let clone: string;
let calls: string;
let sha: string;

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ota-test-')));
  calls = path.join(dir, 'calls.log');
  git(dir, 'init', '-q', '--bare', 'origin.git');
  clone = path.join(dir, 'clone');
  git(dir, 'clone', '-q', 'origin.git', 'clone');
  write(path.join(clone, 'packages/mobile/app.json'), JSON.stringify({ expo: { version: '1.0.6', platforms: ['ios'] } }));
  git(clone, 'add', '.');
  git(clone, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'Ship it');
  git(clone, 'push', '-q', 'origin', 'HEAD');
  sha = git(clone, 'rev-parse', 'HEAD');
  // eas: logs the token it sees and each command; whoami and channel:list answer as the case sets.
  write(path.join(dir, 'eas'), `#!/bin/bash
echo "eas token=\${EXPO_TOKEN:-} $*" >> "${calls}"
case "$1" in
  whoami) exit "\${WHOAMI_EXIT:-0}" ;;
  channel:list)
    if [ -n "\${LIST_FAILS:-}" ]; then echo "An Expo user account is required to proceed." >&2; exit 1; fi
    node -p 'JSON.stringify({ currentPage: [...JSON.parse(process.env.CHANNELS || "[\\"production\\"]").map((name) => ({ name, isPaused: false })), { name: "old", isPaused: true }] })' ;;
  update)
    echo "published for $OTA_APP_VERSION" >> "${calls}"
    echo "skip fingerprint \${EAS_SKIP_AUTO_FINGERPRINT:-no}" >> "${calls}"
    # Fails the first UPDATE_FAILS calls, ending on what UPDATE_SAYS holds.
    node -p "'limit ' + require('net').getDefaultAutoSelectFamilyAttemptTimeout()" >> "${calls}"
    if [ "$(grep -c '^eas .* update ' "${calls}")" -le "\${UPDATE_FAILS:-0}" ]; then printf '%b\\n' "$UPDATE_SAYS" >&2; exit 1; fi ;;
esac
`);
  write(path.join(dir, 'bin/sleep'), `#!/bin/bash\necho "sleep $1" >> "${calls}"\n`);
  // cast vault run <name> -- <cmd>: the token in the command's env when the Vault holds one. The bare
  // name is ambiguous, as in the real Vault, where Union holds an expo-publish-token too.
  write(path.join(dir, 'bin/cast'), `#!/bin/bash
echo "cast $*" >> "${calls}"
if [ "$1 $2 $3" = "vault run expo-publish-token" ]; then
  echo "Error: expo-publish-token is in 2 workspaces (sec-840 team, sec-1143 team): name the one you mean by its short id, like sec-840" >&2; exit 1
fi
if [ "$1 $2 $3 $4" = "vault run sec-1143 --" ]; then
  if [ -z "\${VAULT_HAS:-}" ]; then echo "Error: expo-publish-token has no value yet" >&2; exit 1; fi
  shift 4; EXPO_TOKEN=from-vault exec "$@"
fi
exit 1
`);
  write(path.join(dir, 'bin/bun'), '#!/bin/bash\nexit 0\n');
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function ota(env: Record<string, string>) {
  const base: Record<string, string> = { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, EAS: path.join(dir, 'eas'), TMPDIR: dir } as Record<string, string>;
  delete base.EXPO_TOKEN;
  const r = spawnSync('bash', [OTA, sha], { cwd: clone, env: { ...base, ...env }, encoding: 'utf-8' });
  const log = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf-8').trim().split('\n') : [];
  return { code: r.status, stdout: r.stdout, stderr: r.stderr.trim(), log };
}

describe('ota.sh on a network that fails', () => {
  // What dp-8126 ended on.
  const NETWORK = '✖ Failed to upload\\n\\nrequest to https://api.expo.dev/graphql failed, reason: \\n    Error: GraphQL request failed.';
  const steps = (log: string[]) => log.filter((l) => l.startsWith('sleep ') || /^eas .* update /.test(l)).map((l) => (l.startsWith('sleep ') ? l : 'update'));

  test('the first fetch of a missing commit uses the SSH time limits', () => {
    sha = '1'.repeat(40);
    git(clone, 'remote', 'set-url', 'origin', 'ssh://example.invalid/repo');
    write(path.join(dir, 'bin/ssh'), `#!/bin/bash
echo "ssh $*" >> "${calls}"
exit 1
`);
    const r = ota({ VAULT_HAS: '1', GIT_SSH_COMMAND: 'ssh', GIT_SSH_VARIANT: 'ssh' });
    expect(r.code).not.toBe(0);
    const fetch = r.log.find(line => line.includes('git-upload-pack'));
    expect(fetch).toContain('-o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4');
  }, SLOW_MS);

  test('eas gets five seconds an address to connect in, not 250 ms', () => {
    expect(ota({ VAULT_HAS: '1' }).log).toContain('limit 5000');
  }, SLOW_MS);

  test('an update that ends on a network error is tried again after a pause', () => {
    const r = ota({ VAULT_HAS: '1', UPDATE_FAILS: '2', UPDATE_SAYS: NETWORK });
    expect(r.code).toBe(0);
    expect(steps(r.log)).toEqual(['update', 'sleep 30', 'update', 'sleep 60', 'update']);
  }, SLOW_MS);

  // What dp-9839 ended on: the build stopped at 61%, and eas took it for finished.
  test('a build cut off partway is made again', () => {
    const r = ota({ VAULT_HAS: '1', UPDATE_FAILS: '1', UPDATE_SAYS: "✔ Exported bundle(s)\\n- Uploading...\\n✖ Failed to upload\\nCan't read JSON file: /tmp/codecast-ota.usQw23/packages/mobile/dist/metadata.json\\n└─ Cause: Error: ENOENT: no such file or directory\\n    Error: update command failed." });
    expect(r.code).toBe(0);
    expect(steps(r.log)).toEqual(['update', 'sleep 30', 'update']);
    expect(r.log.filter((l) => /^eas .* update /.test(l)).some((l) => l.includes('--skip-bundler'))).toBe(false);
  }, SLOW_MS);

  test('three network errors end the send, its last words in the output', () => {
    const r = ota({ VAULT_HAS: '1', UPDATE_FAILS: '9', UPDATE_SAYS: NETWORK });
    expect(r.code).toBe(1);
    expect(steps(r.log)).toEqual(['update', 'sleep 30', 'update', 'sleep 60', 'update']);
    expect(r.stdout.trim().endsWith('Error: GraphQL request failed.')).toBe(true);
  }, SLOW_MS);

  test('a build or GraphQL error of any other kind ends it at once, even after a network warning far above', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `bundling ${i}`).join('\\n');
    const r = ota({ VAULT_HAS: '1', UPDATE_FAILS: '9', UPDATE_SAYS: `warning: ECONNRESET\\n${lines}\\nUnable to resolve module ./x\\nError: GraphQL request failed.` });
    expect(r.code).toBe(1);
    expect(steps(r.log)).toEqual(['update']);
  }, SLOW_MS);
});

test('ota.sh records no native fingerprint, which the publishing token may not create', () => {
  const log = ota({ VAULT_HAS: '1' }).log.filter((l) => l.startsWith('skip fingerprint '));
  expect(log).toEqual(['skip fingerprint 1']);
}, SLOW_MS);

describe('ota.sh publishes for every supported app version', () => {
  const commit = (files: Record<string, unknown>) => {
    for (const [f, v] of Object.entries(files)) write(path.join(clone, 'packages/mobile', f), JSON.stringify(v));
    git(clone, 'add', '.');
    git(clone, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'Versions');
    git(clone, 'push', '-q', 'origin', 'HEAD');
    sha = git(clone, 'rev-parse', 'HEAD');
  };
  const published = (log: string[]) => log.filter((l) => l.startsWith('published for ')).map((l) => l.slice(14));

  test('the listed versions, for every platform at once, on one bundle', () => {
    commit({ 'app.json': { expo: { version: '1.0.6', platforms: ['ios', 'android'] } }, 'ota-versions.json': ['1.0.5', '1.0.6'] });
    const r = ota({ VAULT_HAS: '1', CHANNELS: '["production","preview"]' });
    expect(r.code).toBe(0);
    expect(published(r.log).sort()).toEqual(['1.0.5', '1.0.5', '1.0.6', '1.0.6']);
    const sent = r.log.filter((l) => /^eas .* update /.test(l)).map((l) => l.match(/--channel (.*) --message/)![1]);
    expect(sent[0]).toBe('production --platform all');
    expect(sent.slice(1).sort()).toEqual(['preview --platform all --skip-bundler', 'preview --platform all --skip-bundler', 'production --platform all --skip-bundler']);
  }, SLOW_MS);

  test('once the bundle is made the rest go at the same time, and one that fails fails the send after the others are out', () => {
    commit({ 'app.json': { expo: { version: '1.0.6', platforms: ['ios', 'android'] } }, 'ota-versions.json': ['1.0.5', '1.0.6'] });
    // Each of the three waits until all three have begun; then preview's 1.0.6 fails.
    const begun = path.join(dir, 'begun');
    const eas = fs.readFileSync(path.join(dir, 'eas'), 'utf-8');
    write(path.join(dir, 'eas'), eas.replace('  update)\n', () => `  update)
    if [[ "$*" == *--skip-bundler* ]]; then
      mkdir -p "${begun}"; : > "${begun}/$$"
      for _ in $(seq 200); do [ "$(ls "${begun}" | wc -l)" -ge 3 ] && break; /bin/sleep 0.05; done
      [ "$(ls "${begun}" | wc -l)" -ge 3 ] || { echo "published alone"; exit 1; }
      if [[ "$*" == *"--channel preview"* && "$OTA_APP_VERSION" = 1.0.6 ]]; then echo "Error: refused" >&2; exit 1; fi
    fi
`));
    const r = ota({ VAULT_HAS: '1', CHANNELS: '["production","preview"]' });
    expect(r.code).toBe(1);
    expect(published(r.log).sort()).toEqual(['1.0.5', '1.0.5', '1.0.6']);
    expect(r.stdout.trim().split('\n').slice(-2)).toEqual([`Could not publish ${sha.slice(0, 10)} to preview 1.0.6`, 'Error: refused']);
  }, SLOW_MS);

  test('a first publish that failed is tried again with a bundle of its own', () => {
    commit({ 'ota-versions.json': ['1.0.5', '1.0.6'] });
    const r = ota({ VAULT_HAS: '1', UPDATE_FAILS: '1', UPDATE_SAYS: 'getaddrinfo ENOTFOUND api.expo.dev' });
    expect(r.code).toBe(0);
    expect(r.log.filter((l) => /^eas .* update /.test(l)).map((l) => l.includes('--skip-bundler'))).toEqual([false, false, true]);
  }, SLOW_MS);

  test("app.json's own version when the list leaves it out", () => {
    commit({ 'ota-versions.json': ['1.0.5'] });
    expect(published(ota({ VAULT_HAS: '1' }).log)).toEqual(['1.0.5', '1.0.6']);
  }, SLOW_MS);

  test("only app.json's version for a commit older than the list", () => {
    expect(published(ota({ VAULT_HAS: '1' }).log)).toEqual(['1.0.6']);
  }, SLOW_MS);

  test("this app's list holds its own version, and the config publishes as the version asked for", () => {
    const app = require('../app.json').expo;
    expect(require('../ota-versions.json')).toContain(app.version);
    // runtimeVersion must follow the version, or the override below reaches no phone.
    expect(app.runtimeVersion).toEqual({ policy: 'appVersion' });
    const config = require('../app.config.js');
    const before = process.env.OTA_APP_VERSION;
    try {
      process.env.OTA_APP_VERSION = '1.0.5';
      expect(config({ config: { ...app, version: '9.9.9' } }).version).toBe('1.0.5');
      delete process.env.OTA_APP_VERSION;
      expect(config({ config: { ...app, version: '9.9.9' } }).version).toBe('9.9.9');
    } finally {
      if (before === undefined) delete process.env.OTA_APP_VERSION;
      else process.env.OTA_APP_VERSION = before;
    }
  });
});

describe('ota.sh signs in to Expo', () => {
  test("with the Vault's token when it holds one, on every eas call and with no login check", () => {
    const r = ota({ VAULT_HAS: '1', WHOAMI_EXIT: '1' });
    expect(r.code).toBe(0);
    const eas = r.log.filter((l) => l.startsWith('eas '));
    expect(eas).toEqual([
      'eas token=from-vault channel:list --json --non-interactive',
      'eas token=from-vault update --channel production --platform ios --message Ship it --non-interactive',
    ]);
  }, SLOW_MS);

  test('with EXPO_TOKEN from the environment, reading no Vault', () => {
    const r = ota({ EXPO_TOKEN: 'from-env', VAULT_HAS: '1' });
    expect(r.code).toBe(0);
    expect(r.log.some((l) => l.startsWith('cast '))).toBe(false);
    expect(r.log.filter((l) => l.startsWith('eas ')).every((l) => l.startsWith('eas token=from-env '))).toBe(true);
  }, SLOW_MS);

  test("with the machine's own eas login when the Vault has no token", () => {
    const r = ota({});
    expect(r.code).toBe(0);
    expect(r.log.filter((l) => l.startsWith('eas ')).map((l) => l.split(' ')[2])).toEqual(['whoami', 'channel:list', 'update']);
  }, SLOW_MS);

  test('stops before any worktree or upload, naming the machine, when nothing signs it in', () => {
    const r = ota({ WHOAMI_EXIT: '1' });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(`Expo sign-in required on ${spawnSync('hostname', ['-s'], { encoding: 'utf-8' }).stdout.trim()}: no EXPO_TOKEN here, the Vault's expo-publish-token (sec-1143) could not be used (Error: expo-publish-token has no value yet), and no eas login on this machine`);
    expect(r.log.filter((l) => l.startsWith('eas ')).map((l) => l.split(' ')[2])).toEqual(['whoami']);
    expect(git(clone, 'worktree', 'list').split('\n')).toHaveLength(1);
  }, SLOW_MS);

  test("ends on eas's own error when channel:list fails, not a JSON parse of it", () => {
    const r = ota({ VAULT_HAS: '1', LIST_FAILS: '1' });
    expect(r.code).toBe(1);
    expect(r.stderr.split('\n').pop()).toBe('An Expo user account is required to proceed.');
    expect(r.log.some((l) => l.includes(' update '))).toBe(false);
  }, SLOW_MS);
});
