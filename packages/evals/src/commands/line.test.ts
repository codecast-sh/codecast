import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Freeze } from '@platform/evals';
import type { SurfaceMeta } from '../surface';

import type { SurfaceRun } from '../adapters/runs';
import { BASE_REUSE_DAYS, borrowNodeModules, checkArgs, chosenFreezes, dropBaseTree, pinMissingImports, prepareTreeAt, reusableBase, skippedSurfaces } from './line';

// The base worktree runs this checkout's eval tool against the base's prod
// code. A tool import the base cannot satisfy reads this checkout's module; a
// surface adapter's imports always stay the base's.

const put = (root: string, rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

describe('pinMissingImports', () => {
  test('pins only tool imports whose values the base lacks', () => {
    const wt = mkdtempSync(join(tmpdir(), 'line-pin-wt-'));
    const own = mkdtempSync(join(tmpdir(), 'line-pin-own-'));
    const pkg = join(wt, 'packages', 'evals');
    put(wt, 'packages/lib/h.ts', 'export const x = 1;\nexport type T = 1;\n');
    put(own, 'packages/lib/h.ts', 'export const x = 1;\nexport const y = 2;\nexport type T = 1;\n');
    put(own, 'packages/lib/gone.ts', 'export const z = 3;\n');
    put(pkg, 'src/needsNew.ts', "import { x, y as why } from '../../lib/h';\n");
    put(pkg, 'src/baseHas.ts', "import { x, type T } from '../../lib/h';\nexport { x as CALL } from '../../lib/h';\n");
    put(pkg, 'src/typeOnly.ts', "import type { T } from '../../lib/h';\n");
    put(pkg, 'src/deep/fileGone.ts', "import { z } from '../../../lib/gone';\n");
    put(pkg, 'src/local.ts', "import { x } from './baseHas';\n");
    put(pkg, 'src/surfaces/s/index.ts', "import { y } from '../../../../lib/h';\n");

    const pinned = pinMissingImports(pkg, wt, own);

    expect(pinned.sort()).toEqual(['src/deep/fileGone.ts: packages/lib/gone.ts', 'src/needsNew.ts: packages/lib/h.ts']);
    expect(readFileSync(join(pkg, 'src/needsNew.ts'), 'utf8')).toBe(`import { x, y as why } from '${join(realpathSync(own), 'packages/lib/h.ts')}';\n`);
    expect(readFileSync(join(pkg, 'src/deep/fileGone.ts'), 'utf8')).toBe(`import { z } from '${join(realpathSync(own), 'packages/lib/gone.ts')}';\n`);
    expect(readFileSync(join(pkg, 'src/baseHas.ts'), 'utf8')).toBe("import { x, type T } from '../../lib/h';\nexport { x as CALL } from '../../lib/h';\n");
    expect(readFileSync(join(pkg, 'src/typeOnly.ts'), 'utf8')).toBe("import type { T } from '../../lib/h';\n");
    expect(readFileSync(join(pkg, 'src/local.ts'), 'utf8')).toBe("import { x } from './baseHas';\n");
    expect(readFileSync(join(pkg, 'src/surfaces/s/index.ts'), 'utf8')).toBe("import { y } from '../../../../lib/h';\n");
  });
});

describe('pinMissingImports: a tool file reading a surface module', () => {
  test("today's tool importing what a commit's surface lacks reads this checkout's copy; the surface's own imports stay", () => {
    const wt = mkdtempSync(join(tmpdir(), 'line-pin-wt-'));
    const own = mkdtempSync(join(tmpdir(), 'line-pin-own-'));
    const pkg = join(wt, 'packages', 'evals');
    put(wt, 'packages/evals/src/surfaces/org/grade.ts', 'export const GRADE = 1;\n');
    put(own, 'packages/evals/src/surfaces/org/grade.ts', 'export const GRADE = 1;\nexport const moveIn = 2;\n');
    put(pkg, 'src/commands/label.ts', "import { GRADE, moveIn } from '../surfaces/org/grade';\n");
    put(pkg, 'src/commands/plain.ts', "import { GRADE } from '../surfaces/org/grade';\n");

    expect(pinMissingImports(pkg, wt, own)).toEqual(['src/commands/label.ts: packages/evals/src/surfaces/org/grade.ts']);
    expect(readFileSync(join(pkg, 'src/commands/label.ts'), 'utf8')).toBe(`import { GRADE, moveIn } from '${join(realpathSync(own), 'packages/evals/src/surfaces/org/grade.ts')}';\n`);
    expect(readFileSync(join(pkg, 'src/commands/plain.ts'), 'utf8')).toBe("import { GRADE } from '../surfaces/org/grade';\n");
  });
});

describe('pinMissingImports: a tool file reading a workspace package', () => {
  test("a package subpath the commit's copy lacks, or lacks a value of, reads this checkout's copy; an installed package stays", () => {
    const wt = mkdtempSync(join(tmpdir(), 'line-pin-wt-'));
    const own = mkdtempSync(join(tmpdir(), 'line-pin-own-'));
    const pkg = join(wt, 'packages', 'evals');
    const shared = (exports: string[]) => JSON.stringify({ name: '@codecast/shared', exports: Object.fromEntries(exports.map((e) => [`./${e}`, `./${e}.ts`])) });
    // The commit's shared has `old` with one value; today's has a second value and a new subpath.
    put(wt, 'packages/shared/package.json', shared(['old']));
    put(wt, 'packages/shared/old.ts', 'export const kept = 1;\n');
    put(own, 'packages/shared/package.json', shared(['old', 'fresh']));
    put(own, 'packages/shared/old.ts', 'export const kept = 1;\nexport const added = 2;\n');
    put(own, 'packages/shared/fresh.ts', 'export const fresh = 3;\n');
    put(own, 'node_modules/kit/package.json', JSON.stringify({ name: 'kit', exports: { './x': './x.ts' } }));
    put(own, 'node_modules/kit/x.ts', 'export const kit = 4;\n');
    // node_modules as borrowNodeModules leaves them: the workspace link is each side's own copy, the installed package the checkout's.
    for (const side of [wt, own]) {
      mkdirSync(join(side, 'packages/evals/node_modules/@codecast'), { recursive: true });
      symlinkSync(join(side, 'packages/shared'), join(side, 'packages/evals/node_modules/@codecast/shared'));
      symlinkSync(join(own, 'node_modules/kit'), join(side, 'packages/evals/node_modules/kit'));
    }
    put(pkg, 'src/a.ts', "import { fresh } from '@codecast/shared/fresh';\n");
    put(pkg, 'src/b.ts', "import { kept } from '@codecast/shared/old';\n");
    put(pkg, 'src/c/d.ts', "import {\n  kept,\n  added,\n} from '@codecast/shared/old';\n");
    put(pkg, 'src/e.ts', "import { kit } from 'kit/x';\nimport type { Gone } from '@codecast/shared/gone';\n");
    for (const f of ['src/a.ts', 'src/b.ts', 'src/c/d.ts', 'src/e.ts']) put(own, join('packages/evals', f), '');

    const pinned = pinMissingImports(pkg, wt, own);

    const ours = (rel: string) => realpathSync(join(own, rel));
    expect(pinned.sort()).toEqual([`src/a.ts: packages/shared/fresh.ts`, `src/c/d.ts: packages/shared/old.ts`]);
    expect(readFileSync(join(pkg, 'src/a.ts'), 'utf8')).toBe(`import { fresh } from '${ours('packages/shared/fresh.ts')}';\n`);
    expect(readFileSync(join(pkg, 'src/c/d.ts'), 'utf8')).toBe(`import {\n  kept,\n  added,\n} from '${ours('packages/shared/old.ts')}';\n`);
    expect(readFileSync(join(pkg, 'src/b.ts'), 'utf8')).toBe("import { kept } from '@codecast/shared/old';\n");
    expect(readFileSync(join(pkg, 'src/e.ts'), 'utf8')).toBe("import { kit } from 'kit/x';\nimport type { Gone } from '@codecast/shared/gone';\n");
  });
});

describe('checkArgs', () => {
  test("a line base run: the surfaces, the batch and the line's numbers, never the cadence state", () => {
    expect(checkArgs(['settle', 'title'], 'b1', { reps: 2, model: 'm', budget: 1.5, parallel: 2, dry: true, notes: 'line base run' })).toEqual(['check', 'settle', 'title', '--batch', 'b1', '--no-state', '--reps', '2', '--model', 'm', '--budget', '1.5', '--parallel', '2', '--dry', '--notes', 'line base run']);
  });

  test('a bisect probe: its freezes, the bisect cadence, the stop file and the time left', () => {
    expect(checkArgs(['settle'], 'x~abc', { freeze: ['f1', 'f2'], reps: 3, cadence: 'bisect', stopFile: '/h/stop', maxMinutes: 9, notes: 'bisect x' })).toEqual(['check', 'settle', '--batch', 'x~abc', '--no-state', '--freeze', 'f1', '--freeze', 'f2', '--reps', '3', '--cadence', 'bisect', '--stop-file', '/h/stop', '--max-minutes', '9', '--notes', 'bisect x']);
  });
});

describe('chosenFreezes', () => {
  const f = (id: string) => ({ id }) as Freeze;
  test('no guard: no filter, so every freeze of the surfaces runs beside the proven ones', () => {
    expect(chosenFreezes([f('p1')], [])).toBeUndefined();
  });
  test('any guard: only the proven and guard freezes run, on both sides', () => {
    expect(chosenFreezes([f('p1')], [f('g1'), f('g2')])).toEqual(['p1', 'g1', 'g2']);
  });
});

describe('skippedSurfaces', () => {
  const f = (id: string, surface: string, snap = true) => ({ id, meta: { surface, snap } }) as unknown as Freeze;
  const m = (id: string) => ({ id }) as SurfaceMeta;
  const pool = [f('p1', 'guidance'), f('g1', 'guidance'), f('s1', 'settle'), f('n1', 'notes', false)];
  const of = (id: string) => pool.filter((x) => (x.meta as { surface: string }).surface === id);
  const has = (x: Freeze) => Boolean((x.meta as { snap: boolean }).snap);
  test('with guards, a surface holding none of the chosen freezes is skipped, not run and reported crashed', () => {
    const skipped = skippedSurfaces([m('guidance'), m('settle')], of, [pool[0]!], ['p1', 'g1'], has);
    expect([...skipped.keys()]).toEqual(['settle']);
    expect(skipped.get('settle')).toContain('none of the chosen freezes');
  });
  test('a guard-only surface whose guards lack snapshots is skipped', () => {
    expect([...skippedSurfaces([m('notes')], of, [], ['n1'], has).keys()]).toEqual(['notes']);
  });
  test('no guards: a surface with a snapshot freeze runs, one without is skipped', () => {
    expect([...skippedSurfaces([m('settle'), m('notes')], of, [], undefined, has).keys()]).toEqual(['notes']);
  });
});

describe('prepareTreeAt', () => {
  const git = (cwd: string, ...a: string[]) => {
    const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };

  test("a detached tree at a commit with a dirty rep's patch on top; the replayed moments stay this tree's; dropped clean", () => {
    const repo = mkdtempSync(join(tmpdir(), 'line-tree-repo-'));
    const home = mkdtempSync(join(tmpdir(), 'line-tree-home-'));
    const saved = { root: process.env.CODECAST_EVALS_REPO_ROOT, home: process.env.CODECAST_EVALS_HOME };
    process.env.CODECAST_EVALS_REPO_ROOT = repo;
    process.env.CODECAST_EVALS_HOME = home;
    try {
      git(repo, 'init', '-q');
      put(repo, 'packages/app/prompt.ts', 'v1\n');
      put(repo, 'packages/evals/fixtures/case.json', 'moment v1\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-qm', 'one');
      const sha = git(repo, 'rev-parse', 'HEAD');
      // The edits a dirty rep ran: the prompt and the fixture both moved.
      put(repo, 'packages/app/prompt.ts', 'v2 uncommitted\n');
      put(repo, 'packages/evals/fixtures/case.json', 'moment v2\n');
      const patch = join(home, 'edits.patch');
      writeFileSync(patch, `${git(repo, 'diff', '--binary', 'HEAD')}\n`);
      put(repo, 'packages/evals/fixtures/case.json', 'moment today\n');

      const { wt } = prepareTreeAt(sha, { patch, prefix: 'bisect-' });
      expect(wt.startsWith(join(home, 'scratch', 'bisect-'))).toBe(true);
      expect(readFileSync(join(wt, 'packages/app/prompt.ts'), 'utf8')).toBe('v2 uncommitted\n');
      expect(readFileSync(join(wt, 'packages/evals/fixtures/case.json'), 'utf8')).toBe('moment today\n');
      expect(git(wt, 'rev-parse', 'HEAD')).toBe(sha);
      expect(git(repo, 'worktree', 'list')).toContain(wt);

      dropBaseTree(wt);
      expect(existsSync(wt)).toBe(false);
      expect(git(repo, 'worktree', 'list')).not.toContain(wt);
      // A patch that does not apply leaves no tree behind.
      writeFileSync(patch, 'not a patch\n');
      expect(() => prepareTreeAt(sha, { patch, prefix: 'bisect-' })).toThrow();
      expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    } finally {
      for (const [k, v] of [['CODECAST_EVALS_REPO_ROOT', saved.root], ['CODECAST_EVALS_HOME', saved.home]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    // A dozen git processes: seconds on a loaded machine.
  }, 60_000);
});

describe('borrowNodeModules', () => {
  test("installed packages come from the checkout; a workspace package is the tree's own copy, the checkout's when the tree lacks it", () => {
    const root = mkdtempSync(join(tmpdir(), 'line-borrow-root-'));
    const wt = mkdtempSync(join(tmpdir(), 'line-borrow-wt-'));
    // The checkout: an installed package, a relative and an absolute workspace link, and one the tree's commit predates.
    put(root, 'node_modules/react/index.js', 'react\n');
    put(root, 'packages/shared/index.ts', 'shared today\n');
    put(root, 'packages/convex/index.ts', 'convex today\n');
    put(root, 'packages/fresh/index.ts', 'fresh today\n');
    mkdirSync(join(root, 'packages/web/node_modules/@codecast'), { recursive: true });
    symlinkSync('../../../convex', join(root, 'packages/web/node_modules/@codecast/convex'));
    symlinkSync(join(root, 'packages/shared'), join(root, 'packages/web/node_modules/@codecast/shared'));
    symlinkSync('../../../fresh', join(root, 'packages/web/node_modules/@codecast/fresh'));
    symlinkSync(join(root, 'node_modules/react'), join(root, 'packages/web/node_modules/react'));
    // The tree at an old commit: its own shared and convex, no fresh.
    put(wt, 'packages/shared/index.ts', 'shared then\n');
    put(wt, 'packages/convex/index.ts', 'convex then\n');
    mkdirSync(join(wt, 'packages/web'), { recursive: true });

    borrowNodeModules(root, wt);
    const read = (rel: string) => readFileSync(join(wt, 'packages/web/node_modules', rel), 'utf8');
    expect(read('@codecast/convex/index.ts')).toBe('convex then\n');
    expect(read('@codecast/shared/index.ts')).toBe('shared then\n');
    expect(read('@codecast/fresh/index.ts')).toBe('fresh today\n');
    expect(realpathSync(join(wt, 'packages/web/node_modules/react'))).toBe(realpathSync(join(root, 'node_modules/react')));
    // The root's node_modules is borrowed too; a package the tree lacks gets none.
    expect(read('react/index.js')).toBe('react\n');
    expect(existsSync(join(wt, 'node_modules/react/index.js'))).toBe(true);
    expect(existsSync(join(wt, 'packages/fresh'))).toBe(false);
  });
});

describe('reusableBase', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  const hour = 3_600_000;
  const rep = (batch: string, freezeId: string, over: Partial<SurfaceRun> = {}): SurfaceRun =>
    ({ id: `${batch}-${freezeId}`, scenario: '', title: '', seed: 1, startedAt: '', createdAt: new Date(now - hour).toISOString(), status: 'pass', score: 1, gatesFailed: [], missedFloors: [], sends: 0, costUsd: 0.5, realMs: 1, virtualMs: 0, freezeId, model: 'm', batch, cadence: null, liveReads: 0, dirty: false, sourceHash: 'src', freezeSha: `sha-${freezeId}`, ...over }) as SurfaceRun;
  const want = (reps = 2, labeledAt = 0) => ({ sourceHash: 'src', freezes: ['f1', 'f2'].map((id) => ({ id, sha: `sha-${id}`, model: 'm', labeledAt })), reps, now });
  const set = (batch: string, over: Partial<SurfaceRun> = {}) => ['f1', 'f1', 'f2', 'f2'].map((f) => rep(batch, f, over));

  test('the newest set that ran every freeze on the same sources and model, enough times, is reused', () => {
    const older = set('older', { createdAt: new Date(now - 5 * hour).toISOString() });
    expect(reusableBase([...older, ...set('newer')], want())).toBe('newer');
    // Short of reps on one freeze: the older full set wins.
    expect(reusableBase([...older, ...set('newer').slice(1)], want())).toBe('older');
  });

  test('anything that changes what the base would run, or how it is graded, rules a set out', () => {
    for (const over of [{ sourceHash: 'edited' }, { model: 'other' }, { freezeSha: 'resnapshotted' }, { dirty: true }, { status: 'dry' as const }, { status: 'crash' as const }, { cadence: 'fakes' }, { cadence: 'bisect' }, { cadence: 'nightly' }, { cadence: 'nightly+fakes' }, { createdAt: new Date(now - (BASE_REUSE_DAYS + 1) * 24 * hour).toISOString() }]) {
      expect(reusableBase(set('s', over), want())).toBeNull();
    }
    // A label written after the set ran: its verdicts are stale.
    expect(reusableBase(set('s'), want(2, now - hour / 2))).toBeNull();
    expect(reusableBase(set('s'), want(3))).toBeNull();
  });
});
