/**
 * The flags of every git diff whose output is a patch codecast applies, saves or compares, so that a person's diff
 * settings stay out of it: no context lines and git refuses the patch, a submodule printed as a log and git skips it
 * without a word. Read the output as bytes, never as text: git prints a file in any encoding as it is, and decoding one
 * that is not UTF-8 loses it. A caller's own flag goes after these and wins.
 */
export const PATCH_FLAGS = [
  "--binary", "--unified=3", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short", "--ignore-submodules=none",
] as const;
