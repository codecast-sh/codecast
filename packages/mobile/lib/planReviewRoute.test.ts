import { describe, expect, it } from 'bun:test';
import { PLAN_OPEN_OPTIONS, planOfDecision, planPressRoute, planScreenRoute } from './planReviewRoute';

describe('plan review card on the phone', () => {
  it('offers one option, Open plan', () => {
    expect(PLAN_OPEN_OPTIONS.map((o) => o.label)).toEqual(['Open plan']);
  });

  it('opens the plan screen by short id when the store holds the plan, else by id', () => {
    expect(planScreenRoute('p57x', { p57x: { short_id: 'pl-12' } })).toBe('/plan/pl-12');
    expect(planScreenRoute('p57x', {})).toBe('/plan/p57x');
  });

  it('presses an option into the plan screen, and leaves every other decision to its own answer', () => {
    expect(planPressRoute('p57x', { index: 0 }, { p57x: { short_id: 'pl-12' } })).toBe('/plan/pl-12');
    expect(planPressRoute('p57x', { index: 1 }, {})).toBe('/plan/p57x');
    expect(planPressRoute(null, { index: 0 }, {})).toBeNull();
    expect(planPressRoute('p57x', {}, {})).toBeNull();
  });

  it('knows a plan review card from any other decision', () => {
    expect(planOfDecision({ plan_review: { plan_id: 'p57x' } })).toBe('p57x');
    expect(planOfDecision({ plan_review: null })).toBeNull();
    expect(planOfDecision({})).toBeNull();
    expect(planOfDecision(undefined)).toBeNull();
  });
});
