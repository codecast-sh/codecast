/** Colors are on whenever stdout is a TTY, which differs between a local run and CI, so assert on text with escapes stripped. */
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
