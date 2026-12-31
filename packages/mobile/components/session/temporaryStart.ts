// What a new session's create carries for who sees it, on the phone. A temporary session is private from its first write: the
// folder rule (auto share) would otherwise share it, and marking it temporary refuses a session the team can read. So the Temporary
// switch outranks the start-link notice's Share summary, and sends `private` with no team visibility.
export function startSharing(temporary: boolean, shareSummary: boolean): { private: true } | { team_visibility: 'summary' } | Record<string, never> {
  if (temporary) return { private: true };
  return shareSummary ? { team_visibility: 'summary' } : {};
}
