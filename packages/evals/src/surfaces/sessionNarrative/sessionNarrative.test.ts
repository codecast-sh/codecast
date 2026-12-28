// The surface sends production's requests, writes a session that went on from its earlier overview, and reads either shape of reply.
import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { lineOf, narrativeRequest } from '../../../../convex/convex/lib/sessionNarrative';
import { fixturesDir } from '../../paths';
import impl from './index';

const dir = join(fixturesDir(), 'session-narrative');
const fixtures = readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf-8')));
const OVERVIEW = { working: '', about: 'What it is for.', steps: [{ ask: 'Do it', ask_n: 1, story: [{ text: 'It was tried.', n: 1 }, { text: 'It works.', n: 2 }], end: 'done' }], left: [{ text: 'Tell people.', n: 2 }], headline: 'It works.', detail: '', needs: '', now_n: 2 };

async function run(snapshot: any, text: string) {
  const asked: any[] = [];
  const out = await impl.replay(snapshot, { call: async (req: unknown) => (asked.push(req), { text }) } as any);
  return { asked, out, passed: impl.gates(snapshot, out as any).every((g) => g.pass) };
}

test('each case sends the request production sends, once more from the earlier overview when it is a rewrite', async () => {
  expect(fixtures.some((f) => f.snapshot.rewriteFrom)).toBe(true);
  for (const { snapshot } of fixtures) {
    const { asked, out, passed } = await run(snapshot, JSON.stringify(OVERVIEW));
    const recent = snapshot.rows.map((r: any) => lineOf({ _id: `m${r.line}`, ...r }, r.line)).filter(Boolean);
    const previous = { about: 'What it is for.', steps: [{ ask: 'Do it', story: ['It was tried.', 'It works.'], end: 'done' }], left: ['Tell people.'], headline: 'It works.', detail: '', needs: '' };
    expect(asked).toHaveLength(snapshot.rewriteFrom ? 2 : 1);
    expect(asked.at(-1)).toEqual(narrativeRequest({ said: [], notes: [], recent, ...(snapshot.rewriteFrom ? { previous } : {}) }));
    expect(out.reply).toContain('It was tried. It works.');
    expect(out.reply).toContain('Still to do:\n- Tell people.');
    expect(passed).toBe(true);
    expect((await run(snapshot, 'no')).passed).toBe(false);
  }
});
