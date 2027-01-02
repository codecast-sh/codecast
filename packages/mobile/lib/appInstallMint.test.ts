import { describe, expect, test } from 'bun:test';
import { GITHUB_INSTALL_APP_RETURN } from '@codecast/shared/contracts';
import { INSTALL_FAILED_TITLE, INSTALL_UNREACHABLE, finishReturnedInstall, installOutcome, installReturnRoute } from './appInstallMint';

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

describe('the way back from GitHub', () => {
  test("the callback's link opens the screen that finishes the install", () => {
    const { redirectSystemPath } = require('../app/+native-intent');
    const link = `${GITHUB_INSTALL_APP_RETURN}?installation=github-app%3Ai1&confirm=tok&provider=github`;
    const route = '/github-app?installation=github-app%3Ai1&confirm=tok&provider=github';
    expect(installReturnRoute(link)).toBe(route);
    expect(redirectSystemPath({ path: link, initial: false }).replace('codecast://', '/')).toBe(route);
    expect(require('node:fs').existsSync(require('node:path').join(__dirname, '../app/github-app.tsx'))).toBe(true);
    expect(installReturnRoute('codecast://auth/callback?code=c')).toBeNull();
  });

  test('the ticket is spent as the signed-in person', async () => {
    const calls: unknown[] = [];
    const confirm = async (args: unknown) => { calls.push(args); return { ok: true }; };
    expect(await finishReturnedInstall({ installation: 'github-app:i1', confirm: 'tok' }, confirm)).toEqual({ ok: true });
    expect(calls).toEqual([{ installation_id: 'github-app:i1', confirm_token: 'tok' }]);
  });

  test('a refusal reads as a sentence, and a link never shows its own words', async () => {
    const never = async () => { throw new Error('not called'); };
    const said = async (params: object) => ((await finishReturnedInstall(params, never)) as { message: string }).message;
    expect(await said({ error: 'install_not_fresh' })).toContain('Uninstall the Codecast app');
    expect(await said({ error: 'call this number' })).not.toContain('call this number');
    expect(await finishReturnedInstall({ installation: 'i', confirm: 't' }, async () => ({ ok: false, error: 'wrong_user' })))
      .toEqual({ ok: false, message: 'Only the person who started this connection can finish it.' });
  });
});
