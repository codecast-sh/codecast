// Runs the module's native logic tests (run.sh): the keychain item's origin check
// and the launch sweep of the picker's folders, against a stand-in keychain and
// folders of their own. It needs a Swift compiler, so it is skipped anywhere
// without one (a Linux runner); the real keychain and the real tmp are never read.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const hasSwiftc = process.platform === 'darwin' && spawnSync('swiftc', ['--version']).status === 0;

test.skipIf(!hasSwiftc)('the client certificate module\'s native logic passes its own tests', () => {
  const run = spawnSync('sh', [join(import.meta.dir, 'run.sh')], { encoding: 'utf8' });
  expect(`${run.stdout}${run.stderr}`).toContain('ok: ');
  expect(run.status).toBe(0);
}, 240_000);
