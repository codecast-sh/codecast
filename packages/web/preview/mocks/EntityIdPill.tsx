// Preview stand-in for components/EntityIdPill: a session reference drawn as a plain chip, with no resolution behind it.
export function EntityIdPill({ fallback, id }: { fallback?: string; id: string }) {
  return <span className="inline-flex max-w-full items-center rounded-full bg-sol-bg-highlight px-2 py-0.5 text-meta text-sol-text truncate">{fallback ?? id}</span>;
}
