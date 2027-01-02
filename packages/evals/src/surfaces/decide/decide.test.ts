import { describe, expect, test } from 'bun:test';

import { formatDecisionAnswer } from '../../../../shared/contracts/decisionAnswers';

import { answerIn, applyEdit, bashBlock, cardBefore, cardOfCommand, cardOfReply, contextWords, editsOfCommand, formCheck, heldRows, renderCard, sessionText, shellWords } from './index';

// sd-1098's command as the session ran it (jx7c5mj:86).
const REAL = `cast decide "Test 'warm a cold A before pitching' with a randomized holdout?" \\
  -o "Run a holdout :: Half of the As get one check-in first; the other half get pitched as now." \\
  -o "Ship it as the default :: Every cold A gets the check-in first, with no control group." \\
  -o "Leave it :: Keep pitching cold As as now (11% yes)." \\
  --context - <<'EOF2'
The situation lens (ct-68184, four iterations, about $90) measured every pitch.

The shipping rules say no split tests unless you ask for one.
EOF2`;

describe('reading cast decide out of a command', () => {
  test('a multi-line ask with a heredoc context', () => {
    const card = cardOfCommand(REAL)!;
    expect(card.question).toBe("Test 'warm a cold A before pitching' with a randomized holdout?");
    expect(card.options.map((o) => o.label)).toEqual(['Run a holdout', 'Ship it as the default', 'Leave it']);
    expect(card.options[2]!.description).toBe('Keep pitching cold As as now (11% yes).');
    expect(card.context).toBe('The situation lens (ct-68184, four iterations, about $90) measured every pitch.\n\nThe shipping rules say no split tests unless you ask for one.');
  });

  test('a cd prefix, inline context, advisory default and a trailing pipe', () => {
    const card = cardOfCommand(`cd ~/src/x && cast decide 'Pick one?' -o "A :: does a" -o B --advisory --default 2 --context "Line \\"one\\"." 2>&1 | tail -3`)!;
    expect(card).toEqual({ question: 'Pick one?', options: [{ label: 'A', description: 'does a' }, { label: 'B' }], context: 'Line "one".', advisory: true, default: 2 });
  });

  test('a card that is its designs, and the form each kind of choice calls for', () => {
    const designs = cardOfCommand(`cast decide "Which sign-up page?" -o "Photo first" -o "One question" --design 1=a.png --design "2=b.html :: Form" --design today=now.png`)!;
    expect(designs.designs).toEqual(['1=a.png', '2=b.html :: Form', 'today=now.png']);
    expect(renderCard(designs)).toContain('- answer 2: b.html :: Form\n- the screen as it looks today: now.png');
    expect(formCheck(designs, { form: 'designs' }).score).toBe(1);
    expect(formCheck(designs, { form: 'page' }).score).toBe(0);
    expect(formCheck({ ...designs, report: 'page.html' }, { form: 'designs' }).evidence).toBe('it carries a report too');
    expect(formCheck({ ...designs, context: 'word '.repeat(200) }, { form: 'designs' }).evidence).toBe('200 words of background');
    expect(formCheck({ ...designs, designs: ['today=now.png'] }, { form: 'designs' }).score).toBe(0);
    const words = cardOfCommand(REAL)!;
    expect(words.designs).toBeUndefined();
    expect(renderCard(words)).not.toContain('Shown large');
    expect([formCheck(words, { form: 'designs' }).score, formCheck(words, { form: 'page' }).score]).toEqual([0, 1]);
  });

  test('edit and cancel are not asks', () => {
    expect(cardOfCommand('cast decide edit --context "x"')).toBeNull();
    expect(cardOfCommand('cast decide cancel')).toBeNull();
    expect(shellWords('echo hi')).toBeNull();
  });

  test('the card renders the way the queue reads it', () => {
    expect(renderCard(cardOfCommand(REAL)!)).toStartWith("Question: Test 'warm a cold A before pitching' with a randomized holdout?\n\nAnswers:\n1. Run a holdout (Half");
  });
});

describe('an edit of a posted decision', () => {
  // jx7d0g0:4293, which rewrote two cards in one command (sd-4617's context lost its posts page).
  const TWO = `cast decide edit sd-4616 --question "Approve the pitch?" \\
 -o "Pitch :: sends it" -o "Hold" --context - <<'EOF'
Pitch context.
EOF
cast decide edit sd-4617 --question "Approve the posts?" --context - <<'EOF'
The launch date is open again.
EOF`;

  test('every edit in a command, with its id and only the fields it names', () => {
    expect(editsOfCommand(TWO)).toEqual([
      { id: 'sd-4616', fields: { question: 'Approve the pitch?', options: [{ label: 'Pitch', description: 'sends it' }, { label: 'Hold' }], context: 'Pitch context.' } },
      { id: 'sd-4617', fields: { question: 'Approve the posts?', context: 'The launch date is open again.' } },
    ]);
    expect(cardOfCommand(TWO)).toBeNull();
  });

  test('the card before an edit is the posted ask with earlier edits laid on, and the reply edit replaces whole fields', () => {
    const rows = [
      { line: 1, role: 'assistant', content: '', timestamp: 1, tool_calls: [{ name: 'Bash', input: { command: REAL } }] },
      { line: 2, role: 'user', content: '', timestamp: 2, tool_results: [{ content: "Decision posted: Test 'warm a cold A before pitching' with a randomized holdout?\n  id: sd-9\n  category: review" }] },
      { line: 3, role: 'assistant', content: '', timestamp: 3, tool_calls: [{ name: 'Bash', input: { command: 'cast decide edit sd-9 --context "Second version."' } }] },
    ];
    const before = cardBefore(rows as never, 'sd-9', 4)!;
    expect(before.question).toBe("Test 'warm a cold A before pitching' with a randomized holdout?");
    expect(before.context).toBe('Second version.');
    expect(cardBefore(rows as never, 'sd-8', 4)).toBeNull();

    const snap = { title: 't', rows: [], captured_at: '', production: before, edit: { id: 'sd-9', before } };
    const after = cardOfReply(snap, '```bash\ncast decide edit sd-9 --context "Third."\n```')!;
    expect(after.context).toBe('Third.');
    expect(after.options).toEqual(before.options);
    expect(applyEdit(before, { options: [{ label: 'Only' }] }).options).toEqual([{ label: 'Only' }]);
  });
});

describe('the session the replay carries', () => {
  test('after a compaction, only the summary and what followed', () => {
    const rows = [
      { line: 1, role: 'user', content: 'start', timestamp: 1 },
      { line: 2, role: 'system', content: 'Conversation compacted', timestamp: 2 },
      { line: 3, role: 'user', content: 'summary', timestamp: 3 },
      { line: 4, role: 'assistant', content: 'next', timestamp: 4 },
    ];
    expect(heldRows(rows as never).map((r) => r.line)).toEqual([3, 4]);
    expect(sessionText(rows as never)).toStartWith('[3] USER: summary');
  });

  test('keeps the first message and the newest rows, tool calls and output included', () => {
    const rows = [
      { line: 1, role: 'user', content: 'the ask', timestamp: 1 },
      { line: 2, role: 'assistant', content: 'x'.repeat(200_000), timestamp: 2 },
      { line: 3, role: 'assistant', content: '', timestamp: 3, tool_calls: [{ name: 'Bash', input: JSON.stringify({ command: 'ls' }) }] as never },
      { line: 4, role: 'user', content: '', timestamp: 4, tool_results: [{ content: 'a.ts' }] as never },
    ];
    const text = sessionText(rows);
    expect(text).toStartWith('[1] USER: the ask');
    expect(text).toContain('[… 1 earlier messages left out]');
    expect(text).toContain('[3] YOU ran Bash:\nls');
    expect(text).toContain('[4] TOOL OUTPUT:\na.ts');
  });
});

test('a context holding a cast-canvas fence stays inside the command block', () => {
  const reply = "```bash\ncast decide \"Q?\" -o A -o B --context - <<'EOF'\n```cast-canvas\n<div>x</div>\n```\n\nAfter the canvas.\nEOF\n```";
  expect(cardOfCommand(bashBlock(reply))!.context).toBe('```cast-canvas\n<div>x</div>\n```\n\nAfter the canvas.');
});

test('a four-backtick block closes on its own fence', () => {
  const reply = "````bash\ncast decide \"Q?\" -o A -o B --context - <<'EOF'\n```cast-canvas\nx\n```\nEOF\n````";
  expect(cardOfCommand(bashBlock(reply))!.context).toBe('```cast-canvas\nx\n```');
});

test('context words leave a cast-canvas out', () => {
  expect(contextWords('one two\n```cast-canvas\n<div>a b c d</div>\n```\nthree')).toBe(3);
});

describe('the answer a freeze records', () => {
  const card = { question: 'Ship the rollout tonight?', options: [{ label: 'Ship tonight' }, { label: 'Wait for Monday' }], context: '' };
  test('a chosen label is a pick; typed words are not; another question is skipped', () => {
    const tagged = (answer: string, question = card.question) => ({ role: 'user', content: formatDecisionAnswer({ id: 'k1', question, answer }) });
    expect(answerIn([tagged('Wait for Monday')], card)).toEqual({ text: 'Wait for Monday', picked: true });
    expect(answerIn([tagged('Ship, but only to the beta cohort')], card)).toEqual({ text: 'Ship, but only to the beta cohort', picked: false });
    expect(answerIn([tagged('Yes', 'Another question?'), { role: 'assistant', content: 'Decision: Ship tonight' }], card)).toBeNull();
  });
});
