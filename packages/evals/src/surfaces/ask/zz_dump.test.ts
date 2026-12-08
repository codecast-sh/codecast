import { test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { askSurfaceRequests } from '/home/ubuntu/src/codecast/packages/evals/src/surfaces/ask/index';
const DIR='/home/ubuntu/src/codecast/packages/evals/fixtures/ask';
test('dump', async () => {
  for (const f of readdirSync(DIR)) {
    const fx = JSON.parse(readFileSync(`${DIR}/${f}`,'utf8'));
    const r = await askSurfaceRequests(fx.snapshot, '["token","deploy","retry","cap"]');
    console.log('=====', f, 'rows', fx.snapshot.rows.length, 'shown', r.context.shownLines.length);
    console.log(r.request.prompt.slice(0, 6000));
  }
});
