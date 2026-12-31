// Starting a temporary session from the phone: what its create carries for who sees it, and where a mark the server refused or ignored is
// told. The phone mounts no toaster, so temporaryControls sends both to an alert, in the person's language.
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { setActiveLocale } from '@codecast/shared/i18n';

const alerts: { title: string; message?: string; buttons?: unknown }[] = [];
mock.module('@/lib/popups', () => ({ appAlert: (title: string, message?: string, buttons?: unknown) => { alerts.push({ title, message, buttons }); } }));
mock.module('sonner', () => ({ toast: { error: () => { throw new Error('the phone mounts no toaster, so a failure must not go to one'); } } }));
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: { getState: () => ({}), subscribe: () => () => {} } }));
mock.module('@codecast/web/hooks/useI18n', () => ({ useI18n: () => ({ locale: 'en', t: (m: string) => m }) }));
mock.module('@codecast/web/hooks/useTemporarySessions', () => ({ useExpiredOwnerMark: () => null, useTemporaryComposerWords: () => null, useTemporaryDeleteWords: () => ({}), useTemporaryMark: () => null }));
mock.module('@codecast/web/store/temporaryReview', () => ({ reviewConnected: () => true, startDeleteNow: async () => null }));
mock.module('@codecast/web/lib/dispatchBinding', () => ({ wasDispatchFailureReported: () => false }));
mock.module('@codecast/web/store/mutativeMiddleware', () => ({ isParkedDispatchError: () => false, isRefusedDispatchError: (e: unknown) => (e as Error)?.name === 'ConvexError', action: (f: unknown) => f, asyncAction: (f: unknown) => f, sync: (f: unknown) => f }));
mock.module('@codecast/web/lib/errorCause', () => ({ serverErrorText: (e: unknown) => (e instanceof Error ? e.message : String(e)) }));
mock.module('@codecast/web/lib/entityLinks', () => ({ isConvexId: (id: string) => id.length === 32 }));

const ID = 'k17temporaryconversationid000000';
beforeAll(async () => { await import('./temporaryControls'); });
beforeEach(() => { alerts.length = 0; });

describe('what a new session carries for who sees it', () => {
  test('Temporary sends private and no team visibility, whatever Share summary was pressed or the folder says', async () => {
    const { startSharing } = await import('./temporaryStart');
    expect(startSharing(true, true)).toEqual({ private: true });
    expect(startSharing(true, false)).toEqual({ private: true });
    expect(startSharing(false, true)).toEqual({ team_visibility: 'summary' });
    expect(startSharing(false, false)).toEqual({});
  });
});

describe('a refused mark after the create', () => {
  const stamped: string[] = [];
  const store = (mark: () => Promise<unknown>) => ({ stampPostCreateTemporary: (id: string) => { stamped.push(id); }, clearPostCreateTemporary: () => {}, hasPostCreateTemporary: () => true, markTemporary: mark });
  const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

  test('is told in an alert, in the person\'s language, since the phone mounts no toaster', async () => {
    const { markWhenCreated } = await import('@codecast/web/store/temporarySlice');
    await markWhenCreated(store(() => Promise.reject(new Error('Only a private session can be temporary: this one is shared or someone else can reach it'))), 'stub-1', Promise.resolve(ID));
    await settle();
    expect(stamped).toEqual(['stub-1']);
    expect(alerts).toEqual([{ title: 'Could not make this session temporary', message: 'Only a private session can be temporary: this one is shared or someone else can reach it', buttons: undefined }]);
    setActiveLocale('zh-CN');
    try {
      alerts.length = 0;
      await markWhenCreated(store(() => Promise.reject(new Error('Only a private session can be temporary: this one is shared or someone else can reach it'))), 'stub-2', Promise.resolve(ID));
      await settle();
      expect(alerts[0].message).toBe('只有私有会话才能设为临时：此会话已被分享，或其他人可以访问');
    } finally { setActiveLocale('en'); }
  });
});

describe('a mark the server ignored because the session was kept since the person looked', () => {
  test('is told in an alert, in the person\'s language', async () => {
    const { reportMarkIgnored } = await import('@codecast/web/store/temporarySlice');
    alerts.length = 0;
    reportMarkIgnored();
    expect(alerts).toEqual([{ title: 'Could not make this session temporary', message: 'it was kept since you looked', buttons: undefined }]);
    setActiveLocale('zh-CN');
    try {
      alerts.length = 0;
      reportMarkIgnored();
      expect(alerts[0].message).toBe('自你查看后它已被保留');
    } finally { setActiveLocale('en'); }
  });
});
