// The `approval` status codecast last worked out for a change's head (changeApprovals.ts), as schema.ts stores it on a
// pull request's row (pull_requests.approval) and on a run's landing commit (workflow_runs.landing.approval). A leaf:
// schema.ts imports it.
import { v } from "convex/values";
import { automaticReviewValidator } from "./automaticReviewValidator";

export const changeApprovalRecordValidator = v.object({
  head_sha: v.string(),
  state: v.union(v.literal("success"), v.literal("pending"), v.literal("unposted")),
  description: v.string(),
  judged_key: v.optional(v.string()),
  judged_files: v.optional(v.array(v.string())),
  // The key of the pull request's whole diff, which a card that read the change whole approves.
  whole_key: v.optional(v.string()),
  run_id: v.optional(v.id("workflow_runs")),
  // The review's mechanism answer as it counted, and whether this is a Release Captain's revert.
  mechanism: v.optional(v.boolean()),
  captain_revert: v.optional(v.boolean()),
  // The approval card codecast posted, keyed by the judged diff and the question, so a re-post never posts twice;
  // the head whose missing mechanism answer was asked of the review; an engineer told of a merged Captain revert.
  card_key: v.optional(v.string()),
  card_id: v.optional(v.id("session_decisions")),
  review_asked: v.optional(v.string()),
  engineer_told: v.optional(v.boolean()),
  // With no codecast run behind it: what codecast's automatic review said about a head (lib/automaticReview.ts),
  // kept so each head is read once.
  automatic: v.optional(automaticReviewValidator),
  // An automatic review called a head of this pull request a mechanism: every head is a person's to read
  // until a person approves it on a card (changeApprovalRows clearHold). Set by any such answer, whatever its head.
  held: v.optional(v.string()),
});
