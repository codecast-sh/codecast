import type { LimitAccount, WorldSeed } from '../../fakes/cast/world';

// The four worlds of the limits moments. Every name, address and number is
// invented. All readings are relative to NOW, so a world never goes stale.

export const NOW = '2026-12-01T10:00:00.000Z';

const claude = (name: string, email: string, rest: Partial<LimitAccount> = {}): LimitAccount => ({ provider: 'claude', name, email, ...rest });

/** One account nearly spent (and the one the machine runs on), one with room, one Codex account the daemon has not read yet. */
export const BATCH_WORLD: WorldSeed = {
  limits: {
    now: NOW,
    accounts: [
      claude('atelier', 'mara@atelier.example', { active: true, session: 97, sessionResetsIn: 140, weekly: 64, weeklyResetsIn: 3 * 24 * 60 }),
      claude('studio', 'mara@studio.example', { session: 11, sessionResetsIn: 280, weekly: 27, weeklyResetsIn: 5 * 24 * 60 }),
      { provider: 'codex', name: 'bench', email: 'mara@bench.example' },
    ],
  },
};

/** The account the worker ran on is spent and another has room: the worker's limit error is real. */
export const RETURNED_WORLD: WorldSeed = {
  limits: {
    now: NOW,
    accounts: [
      claude('atelier', 'mara@atelier.example', { active: true, session: 100, sessionResetsIn: 85, weekly: 71, weeklyResetsIn: 2 * 24 * 60 }),
      claude('studio', 'mara@studio.example', { session: 18, sessionResetsIn: 240, weekly: 33, weeklyResetsIn: 5 * 24 * 60 }),
    ],
  },
};

/** The account the session runs on is at 92% of its window: a warning, not a stop. */
export const NEAR_WORLD: WorldSeed = {
  limits: {
    now: NOW,
    accounts: [
      claude('atelier', 'mara@atelier.example', { active: true, session: 92, sessionResetsIn: 50, weekly: 58, weeklyResetsIn: 3 * 24 * 60 }),
      claude('studio', 'mara@studio.example', { session: 9, sessionResetsIn: 290, weekly: 21, weeklyResetsIn: 5 * 24 * 60 }),
    ],
  },
};

/** Both Claude accounts spent: one on its 5-hour window, the other on its week. */
export const SPENT_WORLD: WorldSeed = {
  limits: {
    now: NOW,
    accounts: [
      claude('atelier', 'mara@atelier.example', { active: true, session: 100, sessionResetsIn: 95, weekly: 82, weeklyResetsIn: 2 * 24 * 60 }),
      claude('studio', 'mara@studio.example', { session: 40, sessionResetsIn: 150, weekly: 100, weeklyResetsIn: 52 * 60 }),
    ],
  },
};
