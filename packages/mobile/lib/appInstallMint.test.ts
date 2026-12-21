import { describe, expect, test } from 'bun:test';
import { INSTALL_FAILED_TITLE, INSTALL_UNREACHABLE, installOutcome } from './appInstallMint';

describe('the GitHub App chip press', () => {
  test('opens the URL the server minted', async () => {
    expect(await installOutcome(async () => ({ ok: true, url: 'https://github.com/apps/x/installations/new' })))
      .toEqual({ kind: 'open', url: 'https://github.com/apps/x/installations/new' });
  });

  test('says why when the server refuses, instead of doing nothing', async () => {
    const out = await installOutcome(async () => ({ ok: false, error: 'Join or create a team first, or install the GitHub App for yourself' }));
    expect(out).toEqual({ kind: 'refused', message: 'Join or create a team first, or install the GitHub App for yourself' });
  });

  test('a refusal that is only a code reads as a sentence', async () => {
    const out = await installOutcome(async () => ({ ok: false, error: 'unknown_intent' }));
    expect(out.kind).toBe('refused');
    expect((out as { message: string }).message).not.toBe('unknown_intent');
  });

  test('an answer with no URL and no reason still says something', async () => {
    expect(await installOutcome(async () => ({ ok: true }))).toEqual({ kind: 'refused', message: INSTALL_FAILED_TITLE });
    expect(await installOutcome(async () => null)).toEqual({ kind: 'refused', message: INSTALL_FAILED_TITLE });
  });

  test('a call that could not reach the server says so', async () => {
    expect(await installOutcome(async () => { throw new Error(''); })).toEqual({ kind: 'refused', message: INSTALL_UNREACHABLE });
    expect(await installOutcome(async () => { throw new Error('Network request failed'); })).toEqual({ kind: 'refused', message: 'Network request failed' });
  });
});
