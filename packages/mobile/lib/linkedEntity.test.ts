import { describe, expect, test } from 'bun:test';
import { linkedEntity } from './linkedEntity';
import { mobileEntityRoute, mobileRouteForUrl } from './linkRoutes';

/** The screen a tap on the link's pill opens, as EntityPill decides it. */
function pillRoute(url: string): string | null {
  const ref = linkedEntity(url)!;
  return ref.to ? mobileRouteForUrl(ref.to) : mobileEntityRoute(ref.type, ref.id);
}

describe('linkedEntity', () => {
  test("a link to a part of a call's recap draws the call and opens at that part", () => {
    for (const part of ['topic-2', 'summary', 'action-1']) {
      const url = `https://codecast.sh/calls/cl-117?part=${part}`;
      expect(linkedEntity(url)).toEqual({ type: 'call', id: 'cl-117', to: url });
      expect(pillRoute(url)).toBe(`/recording/cl-117?part=${part}`);
    }
  });

  test('a call link keeps its lines or moment in the reference, and a plain one opens the call', () => {
    expect(pillRoute('https://codecast.sh/calls/cl-117?turns=5-9')).toBe('/recording/cl-117?turns=5-9');
    expect(pillRoute('https://codecast.sh/calls/cl-117?t=150')?.startsWith('/recording/cl-117?t=150')).toBe(true);
    expect(linkedEntity('https://codecast.sh/calls/cl-117')).toEqual({ type: 'call', id: 'cl-117' });
  });

  test('a link carrying its share token opens through itself', () => {
    const url = 'https://codecast.sh/plans/pl-88?share=Tok123';
    expect(linkedEntity(url)).toEqual({ type: 'plan', id: 'pl-88', to: url });
  });
});
