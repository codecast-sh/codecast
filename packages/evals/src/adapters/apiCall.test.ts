import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { UsageError } from '@platform/evals/cli';

import { anthropicBody } from '../../../convex/convex/lib/anthropic';
import { CALL_MODEL } from '../models';
import type { SurfaceRequest } from '../surface';
import { type CastRun, keychainKey, postCall, vaultKey } from './apiCall';
import { readCallRun } from './dryRun';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fake Messages API: answers each post with the next reply, recording what it was sent. */
function fakeApi(replies: Array<{ status: number; body: unknown }>) {
  const sent: Array<{ headers: Record<string, string>; body: unknown }> = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push({ headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const r = replies[Math.min(sent.length - 1, replies.length - 1)];
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return sent;
}

const req: SurfaceRequest = { model: CALL_MODEL, max_tokens: 400, system: 'Route the request.', prompt: 'Who owns the mailboxes?' };

describe('a call rep posted with the evals key', () => {
  test("sends prod's exact body (thinking off on the cheap model) with the evals key, and reads back like a harness run", async () => {
    const sent = fakeApi([{ status: 200, body: { content: [{ type: 'text', text: '{"handle":"infra"}' }], stop_reason: 'end_turn', usage: { input_tokens: 120, output_tokens: 9 } } }]);
    const run = join(mkdtempSync(join(tmpdir(), 'evals-apicall-')), 'run');
    expect(await postCall(req, run, 'sk-test')).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toEqual(anthropicBody(req));
    expect(sent[0].body).toMatchObject({ thinking: { type: 'disabled' } });
    expect(sent[0].headers['x-api-key']).toBe('sk-test');
    const r = readCallRun(req, run, 0, 5);
    expect(r).toMatchObject({ text: '{"handle":"infra"}', outputTokens: 9, stopReason: 'end_turn', isError: false, harnessFailure: undefined });
    expect(r.costUsd).toBeGreaterThan(0);
    expect(r.modelUsage[CALL_MODEL]).toMatchObject({ inputTokens: 120, outputTokens: 9 });
    expect(readFileSync(join(run, 'reply.txt'), 'utf8')).toBe('{"handle":"infra"}');
  });

  test('a rate limit is retried; a 400 is the request\'s own fault and graded, not a crash', async () => {
    const sent = fakeApi([
      { status: 429, body: { error: { message: 'rate limited' } } },
      { status: 200, body: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    const run = join(mkdtempSync(join(tmpdir(), 'evals-apicall-')), 'run');
    expect(await postCall(req, run, 'sk-test')).toBe(0);
    expect(sent).toHaveLength(2);
    // The run keeps each try's answer, so a rate limit shows even when the rep succeeded.
    expect(JSON.parse(readFileSync(join(run, 'out.json'), 'utf8')).attempts.map((a: { status: number }) => a.status)).toEqual([429, 200]);

    fakeApi([{ status: 400, body: { error: { message: 'max_tokens too small' } } }]);
    const bad = join(mkdtempSync(join(tmpdir(), 'evals-apicall-')), 'run');
    expect(await postCall(req, bad, 'sk-test')).toBe(1);
    const r = readCallRun(req, bad, 1, 5);
    expect(r.isError).toBe(true);
    expect(r.harnessFailure).toBeUndefined();
  }, 30_000);

  test('an account out of credit answers 400 but is a harness failure, so the rep crashes instead of scoring 0', async () => {
    fakeApi([{ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' } } }]);
    const run = join(mkdtempSync(join(tmpdir(), 'evals-apicall-')), 'run');
    expect(await postCall(req, run, 'sk-test')).toBe(1);
    expect(readCallRun(req, run, 1, 5).harnessFailure).toContain('credit balance');
  }, 30_000);

  test('a 200 whose body is cut off mid-read is retried, then a harness failure, never an empty reply graded 0', async () => {
    let posts = 0;
    globalThis.fetch = (async () => {
      posts++;
      return new Response('{"content":[{"type":"te', { status: 200 });
    }) as unknown as typeof fetch;
    const run = join(mkdtempSync(join(tmpdir(), 'evals-apicall-')), 'run');
    expect(await postCall(req, run, 'sk-test')).toBe(1);
    expect(posts).toBe(4);
    const r = readCallRun(req, run, 1, 5);
    expect(r.isError).toBe(true);
    expect(r.harnessFailure).toContain('did not arrive as a message');
  }, 60_000);

  test('a service that stays down is a harness failure, so the rep crashes instead of scoring 0', async () => {
    fakeApi([{ status: 529, body: { error: { message: 'overloaded' } } }]);
    const run = join(mkdtempSync(join(tmpdir(), 'evals-apicall-')), 'run');
    expect(await postCall(req, run, 'sk-test')).toBe(1);
    expect(readCallRun(req, run, 1, 5).harnessFailure).toContain('API error 529');
  }, 60_000);
});

describe('the evals key from the macOS keychain', () => {
  const answer = (r: { status: number | null; stdout?: string; error?: Error }) => () => ({ stdout: '', ...r });

  test('reads the key, and an item that is not there is no key', () => {
    expect(keychainKey(answer({ status: 0, stdout: 'sk-ant-x\n' }))).toBe('sk-ant-x');
    expect(keychainKey(answer({ status: 44 }))).toBeNull();
  });

  test('a locked keychain that never answers stops the run with what to do, instead of hanging it or falling back to another request', () => {
    const timedOut = Object.assign(new Error('spawnSync security ETIMEDOUT'), { code: 'ETIMEDOUT' });
    expect(() => keychainKey(answer({ status: null, error: timedOut }))).toThrow(/locked; log in on this Mac/);
  });
});

describe('the evals key read from the Codecast vault', () => {
  const answers = (r: Partial<CastRun>) => () => ({ status: null, stdout: '', stderr: '', ...r });

  test('a filled secret is the key; an unfilled one, or no cast on the machine, is no key', () => {
    let asked: string[] = [];
    const key = vaultKey((args) => {
      asked = args;
      return { status: 0, stdout: 'sk-test\n', stderr: '' };
    });
    expect(key).toBe('sk-test');
    expect(asked.slice(0, 5)).toEqual(['vault', 'get', 'codecast-evals-anthropic-key', '--team', 'Codecast']);
    expect(vaultKey(answers({ status: 0, stdout: '\n' }))).toBeNull();
    expect(vaultKey(answers({ status: 1, stderr: 'Error: codecast-evals-anthropic-key has no value yet' }))).toBeNull();
    expect(vaultKey(answers({ error: Object.assign(new Error('spawnSync cast ENOENT'), { code: 'ENOENT' }) }))).toBeNull();
  });

  test('a read that waits on an approval, or times out, stops the run and says why', () => {
    const waits = () => vaultKey(answers({ status: 3, stderr: 'Ask first:\nsee sd-1\n' }));
    expect(waits).toThrow(UsageError);
    expect(waits).toThrow(/approval.*Ask first: see sd-1$/);
    const slow = () => vaultKey(answers({ error: Object.assign(new Error('spawnSync cast ETIMEDOUT'), { code: 'ETIMEDOUT' }) }));
    expect(slow).toThrow(UsageError);
    expect(slow).toThrow(/longer than 30s/);
  });
});
