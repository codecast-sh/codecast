/** How long, as precise as it is worth reading: `<1m`, `12m`, `1h 22m`, past 10h the hours (`20h`), then `3d 2h`. */
export function deployElapsed(ms: number): string {
  const mins = Math.floor(Math.max(0, ms) / 60_000);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  if (h >= 24) return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
  const m = mins % 60;
  return m && h < 10 ? `${h}h ${m}m` : `${h}h`;
}
