// Compiles each Swift unit under Tests/<name>/main.swift with the sources it covers and runs it. A unit
// exits nonzero and prints FAIL lines on a failure. Skipped everywhere but macOS with swiftc, and kept out of
// the pod: the podspec only globs ios/.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hasSwift = process.platform === 'darwin' && spawnSync('xcrun', ['--find', 'swiftc']).status === 0;
const ios = (name: string) => join(import.meta.dir, 'ios', name);

function runSwiftUnit(name: string, sources: string[], args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), `fileviewer-${name}-`));
  try {
    const out = join(dir, name);
    const build = spawnSync(
      'xcrun',
      ['swiftc', '-swift-version', '5', '-o', out, ...sources.map(ios), join(import.meta.dir, 'Tests', name, 'main.swift')],
      { encoding: 'utf8', env: { ...process.env, HOME: dir } },
    );
    expect(build.status, build.stderr).toBe(0);
    const run = spawnSync(out, args, { encoding: 'utf8' });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toMatch(/^ok/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!hasSwift)('file viewer Swift units', () => {
  test('machine: every order of the events keeps the properties, a refused present is retried, the JS restart and the sign-out end an open', () => {
    runSwiftUnit('machine', ['FileViewerMachine.swift'], ['8']);
  }, 120_000);
  test('sniff: what is refused before Quick Look, the allowlist for doc, xls, ppt and rtf', () => {
    runSwiftUnit('sniff', ['FileViewerSniff.swift', 'FileViewerDownload.swift', 'FileViewerFiles.swift']);
  }, 120_000);
  test('origin: the exact origin rule for the access headers', () => {
    runSwiftUnit('origin', ['FileViewerDownload.swift', 'FileViewerFiles.swift']);
  }, 120_000);
  test('trips: the background count at a touch time', () => {
    runSwiftUnit('trips', ['FileViewerTrips.swift']);
  }, 120_000);
  test('links: only web pages leave the viewer for the system', () => {
    runSwiftUnit('links', ['FileViewerLinks.swift']);
  }, 120_000);
  test('download: the partial file stays in the open folder, the cap holds while the bytes arrive, nothing is left on a failure', () => {
    runSwiftUnit('download', ['FileViewerDownload.swift', 'FileViewerFiles.swift']);
  }, 120_000);
});
