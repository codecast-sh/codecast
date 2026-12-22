/**
 * Conversation fields a share-link viewer never gets: the owner's machine,
 * accounts, team, unsent draft, launch flags and host paths. The read-only
 * share view draws none of them; they only describe the owner's setup.
 */
export const SHARE_HIDDEN_CONVERSATION_FIELDS = [
  "stable_context",
  "team_id",
  "owner_device_id",
  "subagent_slot_device",
  "claude_profile",
  "claude_profile_model",
  "codex_profile",
  "codex_profile_model",
  "opencode_profile",
  "opencode_profile_model",
  "cc_account",
  "cc_account_auto",
  "cc_account_model_pin",
  "codex_account",
  "cli_flags",
  "draft_message",
  "fork_daemon_args",
  "local_mirror",
  "migration",
  "cloud_placement_token",
  "cloud_seed",
  "cloud_checkout_path",
  "worktree_path",
  "needs_input_notified_key",
  "hand_wake_notified_key",
  "title_embedding",
  "peer_transfer",
] as const;

/** The conversation fields that name the account a trigger's run is held to. A reader who is not the trigger's owner gets
 *  none of them once the run holds a pin (`cc_pin_fixed` is a boolean): every place that hides `cc_account` from such a
 *  reader hides this whole list, so a new field that names the account joins here and nowhere else. */
export const TRIGGER_PIN_ACCOUNT_FIELDS = ["cc_account", "cc_account_model_pin"] as const;
