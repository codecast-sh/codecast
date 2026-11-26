import { test } from 'bun:test';
import { readFileSync } from 'fs';
import { handoffSurfaceRequest } from '/home/ubuntu/src/codecast/packages/evals/src/surfaces/handoff/index';
test('x', () => {
  const s = JSON.parse(readFileSync('/home/ubuntu/.local/share/codecast/evals/snapshots/handoff/6b6c6f198560.json','utf8'));
  const snap = s.snapshot ?? s;
  const { input, request } = handoffSurfaceRequest(snap);
  console.log('msgs', input.messages.length);
  for (const m of input.messages) console.log('---', m.role, m.content.length, JSON.stringify(m.content.slice(0, 300)));
  console.log(JSON.stringify(request).length);
});
