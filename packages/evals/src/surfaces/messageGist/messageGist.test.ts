// The message-gist surface asks production's request, and its gates read the reply per message.
import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { gistRequest } from '../../../../convex/convex/lib/messageGist';
import { fixturesDir } from '../../paths';
import impl from './index';

const dir = join(fixturesDir(), 'message-gist');
const fixtures = readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf-8')));

test('each case sends the request production sends, and a summary for every message passes the gates', async () => {
  for (const { snapshot } of fixtures) {
    let asked: unknown;
    const text = JSON.stringify({ lines: snapshot.messages.map((_: string, i: number) => ({ message: i + 1, text: 'The export is held up; ask the account owner for a new key.' })) });
    const out = await impl.replay(snapshot, { call: async (req: unknown) => { asked = req; return { text }; } } as any);
    expect(asked).toEqual(gistRequest(snapshot.messages));
    expect((impl.gates!(snapshot, out as any) as Array<{ pass: boolean }>).every((g) => g.pass)).toBe(true);
    const bad = await impl.replay(snapshot, { call: async () => ({ text: '{"lines":[{"message":1,"text":"Finish ct-4502."}]}' }) } as any);
    expect((impl.gates!(snapshot, bad as any) as Array<{ pass: boolean }>).some((g) => !g.pass)).toBe(true);
  }
});
