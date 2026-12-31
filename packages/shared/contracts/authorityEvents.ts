// The kinds of the authority audit (convex lib/authorityEvents.ts writes the
// rows, `cast audit` reads them): every way authority is granted or changed.
// One list, so `cast audit --help` names exactly what the server writes.
export const AUTHORITY_EVENT_KINDS = [
  "permission_answered",
  "permission_rule_saved",
  "permission_rule_removed",
  "share_link_minted",
  "share_link_revoked",
  "share_link_redeemed",
  "conversation_visibility_changed",
  "org_role_trust_changed",
  "org_role_caps_changed",
  "org_role_authority_changed",
  "org_proposal_accepted",
  "team_member_added",
  "team_member_removed",
  "team_member_role_changed",
  "team_member_visibility_changed",
  "staff_daemon_command",
  "team_read_key_minted",
  "team_read_key_revoked",
  "team_read_key_used",
  // Who owns a session: its people, its team, its role, the session it works
  // for (convex lib/ownersAudit.ts), and a wait its agent owner passed up to them.
  "session_owners_changed",
  "session_wait_passed_up",
  // Vault groups (convex vaultAccess.ts): a group made, renamed or deleted, a person added or removed.
  "vault_group_created",
  "vault_group_renamed",
  "vault_group_deleted",
  "vault_group_member_added",
  "vault_group_member_removed",
  // The team's Vault opened to its admins only, or no longer (vaultAccess.setAdminsOnly).
  "vault_admins_only_changed",
  // The GitHub token of one CLI release, given to the machine sending it (convex releaseToken.ts).
  "release_token_given",
] as const;
export type AuthorityEventKind = (typeof AUTHORITY_EVENT_KINDS)[number];
