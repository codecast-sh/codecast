import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { claimRunFolder, runFolderName } from './layout';

describe('claimRunFolder', () => {
  test('two reps started in the same millisecond get separate folders', () => {
    const root = join(mkdtempSync(join(tmpdir(), 'evals-layout-')), 'runs');
    const at = Date.parse('2026-11-16T23:00:16.506Z');
    const a = claimRunFolder(root, 'role-wake', '1feb62a0aaaa', 1, at);
    const b = claimRunFolder(root, 'role-wake', '1feb62a0aaaa', 1, at);
    expect(a).toEqual({ dir: join(root, runFolderName('role-wake', '1feb62a0aaaa', 1, at)), at });
    expect(b).toEqual({ dir: join(root, runFolderName('role-wake', '1feb62a0aaaa', 1, at + 1)), at: at + 1 });
    expect(readdirSync(root).sort()).toEqual(['role-wake-1feb62a0-seed1-2026-11-16T23-00-16-506Z', 'role-wake-1feb62a0-seed1-2026-11-16T23-00-16-507Z']);
  });
});
