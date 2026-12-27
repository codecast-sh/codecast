// What a move and `cast run` leave of a checkout: every untracked file named
// like a credential, except the setup files the project names itself. A sync
// and a cloud start apply the same rule through cloud/syncSide.ts.

import { CREDENTIAL_FILE_NAMES, matchesContextPattern } from "../cloud/mirror/discovery.js";
import type { LeaveNames } from "../wipSnapshot.js";
import { namedCopyEntries } from "../workspace/copyFiles.js";
import { leftOutNames } from "../workspace/leftOut.js";

/** Whether a path, or a folder on the way to it, is named like a credential. */
export const isCredentialFileName = (rel: string): boolean => rel.split("/").some((seg) => CREDENTIAL_FILE_NAMES.some((p) => matchesContextPattern(p, seg.toLowerCase())));

const within = (list: readonly string[], rel: string) => list.some((p) => rel === p || rel.startsWith(`${p}/`));

/** The rule as cloud/syncSide.ts takes it. */
export const credentialScope = (rule: CredentialRule) => rule.also ? { copyList: [...rule.also], setupStays: true } : { copyList: [...rule.except] };

export interface CredentialRule extends LeaveNames {
  /** For an untracked file, by its path in the checkout. */
  leave: (rel: string) => boolean;
}

export function credentialRule(root: string): CredentialRule {
  let except: string[] = [];
  try { except = namedCopyEntries(root).map((p) => p.replace(/^\.\//, "").replace(/\/+$/, "")).filter(Boolean); } catch { /* a broken manifest stops the move where its files are copied */ }
  // Under a leave-out list these files are carried whole nowhere: a move copies its setup files itself, trimmed (session-move.ts copyGitignoredFiles).
  if (leftOutNames(root).length) return { names: CREDENTIAL_FILE_NAMES, except: [], also: except, leave: (rel) => isCredentialFileName(rel) || within(except, rel) };
  return { names: CREDENTIAL_FILE_NAMES, except, leave: (rel) => isCredentialFileName(rel) && !within(except, rel) };
}
