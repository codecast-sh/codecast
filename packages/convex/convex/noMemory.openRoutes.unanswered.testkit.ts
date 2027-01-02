// The open routes the sweep cannot prove anything about (noMemory.openRoutes.test.ts), by what the person's own call got back
// with the body the sweep builds. Only a route whose answer names the session the call named (its uuid, short id, id or
// words) is proven: the sweeps for an agent and for a session without memory then look for that session's words in what
// they get. The rest are listed here, each in the group it falls in:
//   error:    a 200 that says {"error": ...} (Role not found, a state the write needs, a feature that is off);
//   empty:    null, [] or {};
//   silent:   an answer without the session (a list that holds none, an acknowledgement);
//   rejected: a status other than 200 (a validator the sweep cannot satisfy, a refusal).
// To prove a route, seed the row it needs (noMemory.openRoutes.seeds.testkit.ts) or give it a body (ROUTE_BODIES), then take
// it off the list. The test fails on a route that moves group, and on a listed route that is gone.
export const UNPROVEN = {
  error: new Set(`
/cli/anchor/link-channel /cli/anchor/say /cli/artifacts/comment /cli/chat/slack/channels /cli/chat/slack/link
/cli/decide/answer /cli/decide/comment /cli/decide/escalate /cli/decide/pass-to /cli/decide/read /cli/decide/readers
/cli/decide/recommend /cli/decide/show /cli/flows/retire /cli/imsg/event /cli/imsg/send
/cli/integrations/connect-token /cli/integrations/connect-url /cli/integrations/disconnect /cli/intent/verify
/cli/mail/archive /cli/mail/draft /cli/mail/ls /cli/mail/read /cli/mail/reply /cli/mail/search /cli/mail/send
/cli/mcp/add /cli/mcp/call /cli/mcp/calls /cli/mcp/describe /cli/mcp/key /cli/mcp/refresh /cli/mcp/remove
/cli/mcp/set-tools /cli/mcp/tools /cli/mods/call /cli/mods/get-version /cli/mods/local-device /cli/mods/log
/cli/mods/logs /cli/mods/publish-state /cli/mods/push /cli/mods/remove /cli/mods/rollback /cli/mods/secret-set
/cli/mods/secrets /cli/mods/set-enabled /cli/mods/versions /cli/objects/create /cli/objects/get /cli/objects/update
/cli/org/apply-decision /cli/pr/auto-merge /cli/pr/close /cli/pr/comment /cli/pr/draft /cli/pr/edit /cli/pr/merge
/cli/pr/reopen /cli/pr/reviewers /cli/pr/threads/resolve /cli/pr/threads/unresolve /cli/pr/update-branch
/cli/priorities/correction-delete /cli/priorities/link /cli/priorities/milestone /cli/priorities/notes-seen
/cli/priorities/step /cli/priorities/tell /cli/stack/add /cli/stack/policy /cli/stack/remove
/cli/stack/reorder /cli/stack/show /cli/text/me /cli/text/send /cli/vault/ask-first /cli/vault/fulfill
/cli/vault/refresh /cli/vault/request /cli/vault/restore /cli/vault/rm /cli/vault/rotate /cli/vault/show
/cli/vault/touch-id /cli/vault/update /cli/vault/versions
/cli/vault/admins-only
/cli/plan/review
`.trim().split(/\s+/)),
  empty: new Set(`
/cli/accounts/recovery-status /cli/agents/get /cli/agents/list /cli/agents/resolve /cli/anchor/channels
/cli/calls/bots/list /cli/calls/get /cli/calls/list /cli/calls/recordings /cli/cap/bindings /cli/cap/consents
/cli/cap/kit/adoptions /cli/cap/kit/version /cli/cap/status /cli/chains/get /cli/chains/list /cli/chains/resolve
/cli/deploys/get /cli/deploys/target/for-deploy /cli/entities/type /cli/envs/goal-levels /cli/envs/list
/cli/envs/standings /cli/events/groups /cli/events/list /cli/flow/live/show /cli/initiatives/get /cli/initiatives/list
/cli/integrations/sources /cli/line/trial/cards /cli/line/trial/projects /cli/live/access /cli/live/elements
/cli/live/leave /cli/live/versions /cli/mcp/list /cli/metrics/list /cli/moments/rejudge /cli/moments/retry
/cli/moments/rulings /cli/orchestration/events /cli/org/template/catalog /cli/org/template/instances /cli/pipelines
/cli/plans/get /cli/plans/list /cli/plans/telemetry /cli/plans/templates /cli/progress/latest /cli/progress/replay
/cli/projects/updates /cli/repo-lease/place /cli/review/list /cli/sessions/command-results /cli/sharing/impact
/cli/sharing/session /cli/signal/judge-defects /cli/sources/list /cli/tasks/due /cli/tasks/resolve
/cli/team-cli-floor/forced /cli/work/list /cli/workflow-runs/by-external
/cli/code-changes/list
`.trim().split(/\s+/)),
  silent: new Set(`
/cli/priorities/run
/cli/accounts/continue-blocked /cli/accounts/restamp-park /cli/accounts/switch /cli/agents/upsert /cli/alert
/cli/anchor/create /cli/anchor/say-chat /cli/anchor/unlink-channel /cli/artifacts/attach /cli/artifacts/data
/cli/artifacts/delete /cli/artifacts/list /cli/artifacts/view /cli/brief/edit /cli/browser/frame /cli/cap/kit/applied
/cli/cap/kit/list /cli/cap/kit/remove /cli/cap/kit/upload-url /cli/cap/surfaces /cli/cap/unbind /cli/chat/add-agents
/cli/chat/archive /cli/chat/channels /cli/chat/create-channel /cli/chat/lines-since /cli/chat/mark-read
/cli/chat/people /cli/chat/search /cli/chat/send /cli/chat/slack/people /cli/chat/slack/status /cli/ci/gate
/cli/decide/stale /cli/deploys/targets/poll /cli/docs/comment /cli/docs/delete /cli/docs/share /cli/docs/unshare
/cli/envs/cases/log /cli/envs/held/log /cli/goals/brief /cli/images/owned /cli/images/upload-url /cli/imsg/access
/cli/integrations/list /cli/keys/get /cli/keys/set /cli/labels/create /cli/labels/list /cli/line/deploy/stage
/cli/line/fixloop/cursor /cli/line/fixloop/record /cli/line/fixloop/summary /cli/line/problem-cost
/cli/line/profile/publish /cli/main-red/open /cli/me/emails /cli/metrics/backfill /cli/model/budget
/cli/mods/claim-calls /cli/mods/guide /cli/mods/list /cli/mods/local /cli/objects/kinds /cli/objects/list
/cli/orchestration/emit /cli/org/create /cli/org/person /cli/org/person/set /cli/org/proposal/accept-all
/cli/org/proposal/decide /cli/org/proposal/withdraw /cli/org/reparent-person /cli/org/reset /cli/org/retire
/cli/org/roles /cli/org/staff /cli/org/template/learning /cli/org/template/learning/set /cli/org/update
/cli/plans/create /cli/plans/log/unread /cli/plans/snippet /cli/pr/events /cli/pr/ls /cli/pr/notes /cli/pr/resolve
/cli/pr/threads /cli/priorities/correct /cli/priorities/create /cli/priorities/set /cli/progress/append
/cli/projects/create /cli/projects/get /cli/projects/list /cli/projects/post /cli/projects/timeline
/cli/projects/update /cli/release/sweep /cli/replays/list /cli/replays/search /cli/review/add /cli/reviews/status
/cli/role/authority /cli/role/caps /cli/role/create /cli/role/icon /cli/role/limits /cli/role/line
/cli/role/line/merge /cli/role/line/set /cli/role/pause /cli/role/reports /cli/role/resume /cli/role/retire
/cli/role/self /cli/role/update /cli/sessions/pin /cli/sessions/share /cli/sessions/unpin /cli/sharing/delete
/cli/sharing/overview /cli/sharing/rule /cli/sharing/rule/remove /cli/sharing/stats /cli/sharing/sync /cli/signal/ls
/cli/stack/create /cli/stack/ls /cli/sync-settings /cli/sync-settings/update /cli/team-cli-floor/fleet
/cli/team-cli-floor/lower /cli/team/focus /cli/teams /cli/teams/mappings /cli/teams/projects /cli/terminal/clipboard
/cli/terminal/frame /cli/vault/list /cli/vault/redaction-values /cli/vault/redaction-version /cli/vault/register
/cli/vault/upload-url /cli/whoami /cli/work/claim /cli/work/comment /cli/work/create /cli/work/dep /cli/work/evidence
/cli/work/heartbeat /cli/work/page /cli/work/promote /cli/work/resume /cli/work/stranded
/cli/work/undep /cli/work/update /cli/workflow-runs/list /cli/workflow-runs/live-on-device
/cli/workflows/line-version /cli/workflows/list /cli/workflows/pool /cli/workflows/upsert
/cli/workflows/workspace-facts
/cli/artifacts/shown /cli/deploys/release-token /cli/role/failover /cli/ship-to-live/ciLeases /cli/ship-to-live/deploys
/cli/ship-to-live/grants /cli/ship-to-live/runs /cli/vault/admins-only-preview /cli/vault/redaction-digests
`.trim().split(/\s+/)),
  rejected: new Set(`
/cli/accounts/publish /cli/accounts/save /cli/agents/remove /cli/anchor/brief /cli/anchor/decommission
/cli/anchor/resolve /cli/anchor/wake /cli/artifacts/audience /cli/artifacts/edit /cli/artifacts/email-unlock /cli/artifacts/identity
/cli/artifacts/manage /cli/artifacts/publish /cli/artifacts/rollback /cli/artifacts/unlock /cli/artifacts/upload
/cli/auth-request /cli/bookmark /cli/bookmark/delete /cli/calls/board /cli/calls/bots/cancel /cli/calls/bots/send
/cli/calls/frame-share /cli/calls/pin /cli/calls/pins /cli/calls/unpin /cli/cap/bind /cli/cap/kit/publish
/cli/cap/mode /cli/cap/resolve /cli/cap/toggle /cli/cap/why /cli/cast/env-machine /cli/chains/remove
/cli/chains/upsert /cli/changes/mark-deploy /cli/chat/anchor-follow /cli/chat/message /cli/chat/open-dm
/cli/chat/react /cli/chat/remove-agent /cli/chat/reply /cli/chat/slack/dms /cli/chat/slack/map /cli/chat/slack/unlink
/cli/chat/slack/update /cli/chat/stop /cli/chat/thread /cli/checkouts /cli/checkouts/report /cli/ci/failures
/cli/ci/lease/claim /cli/ci/lease/enqueue /cli/ci/lease/finish /cli/ci/lease/heartbeat /cli/ci/lease/pending
/cli/ci/lease/register-pool /cli/ci/lease/release /cli/ci/log /cli/ci/queue /cli/ci/record /cli/ci/request /cli/ci/request/end /cli/ci/show
/cli/claim-auth /cli/closed-pictures/remove /cli/closed-pictures/upload /cli/command-claim /cli/command-result /cli/connector/calls /cli/connector/capabilities
/cli/connector/do /cli/connector/read /cli/connector/refresh /cli/conversations/count
/cli/conversations/delete-by-path /cli/decide /cli/decisions/delete /cli/deploys/added-by /cli/deploys/main-commits
/cli/deploys/pause /cli/deploys/pause/grant /cli/deploys/pause/lift /cli/deploys/pause/status /cli/deploys/rollback
/cli/deploys/ship-pass /cli/deploys/target/request /cli/deploys/targets/publish /cli/devices/claim-account
/cli/docs/lab /cli/email/unsubscribe /cli/enroll /cli/envs/cases/open /cli/envs/cases/page /cli/envs/cases/put
/cli/envs/get /cli/envs/held/open /cli/envs/held/page /cli/envs/held/put /cli/envs/link /cli/envs/record
/cli/envs/record-cases /cli/events/group /cli/events/issue /cli/events/set-status /cli/exchange-token
/cli/expectations/brief /cli/expectations/propose /cli/expectations/resolve /cli/expectations/show /cli/flow/live/bar
/cli/flow/live/hold /cli/flow/live/off /cli/flow/live/on /cli/flow/live/unhold /cli/flows/versions /cli/heartbeat
/cli/images/remove /cli/images/upload /cli/images/url /cli/initiatives/add-project /cli/initiatives/create
/cli/initiatives/post /cli/initiatives/record /cli/initiatives/remove-project /cli/initiatives/report
/cli/initiatives/update /cli/integrations/add-source /cli/integrations/candidates /cli/integrations/remove-source
/cli/integrations/sync /cli/integrations/update-source /cli/labels/remove /cli/labels/rename /cli/line-tries/report
/cli/line/deploy/report /cli/line/deploy/request /cli/line/dissolve /cli/line/merge/check /cli/line/merge/record
/cli/line/requeue /cli/line/trial/answer /cli/line/trial/dispatch /cli/line/trial/dispatch-set /cli/line/trial/drop
/cli/line/trial/rebuild /cli/line/trial/recard /cli/line/trial/rerun /cli/line/trial/run-target /cli/line/trial/runs
/cli/line/trial/set /cli/line/trial/spend /cli/line/trial/spend-add /cli/line/trial/spend-rm /cli/line/trial/sweep
/cli/live/apply /cli/live/checkpoint /cli/live/draft /cli/live/presence /cli/live/remote /cli/live/restore
/cli/live/state-at /cli/local-checkouts /cli/log /cli/log-batch /cli/mcp /cli/media/sign /cli/messages/cancel
/cli/messages/send /cli/messages/status /cli/metrics/create /cli/metrics/get /cli/metrics/points-rm /cli/metrics/query
/cli/metrics/redefine /cli/metrics/remove /cli/metrics/update /cli/model/call /cli/mods/finish-call /cli/mods/get-call
/cli/mods/local-report /cli/moments/claim /cli/moments/complete /cli/moments/freshness /cli/moments/judged
/cli/moments/publish /cli/oauth/register /cli/oauth/token /cli/org/assistant /cli/org/proposal/decide-ask
/cli/org/proposal/hire /cli/org/propose /cli/org/reparent /cli/org/reparent-session /cli/org/role-managers
/cli/org/scope /cli/org/template/activate /cli/org/template/charter /cli/org/template/evidence /cli/org/template/get
/cli/org/template/instance /cli/org/template/instance-status /cli/org/template/learn/due /cli/org/template/learn/pass
/cli/org/template/learn/promote /cli/org/template/learn/rollout /cli/org/template/learn/status
/cli/org/template/lesson /cli/org/template/lesson-status /cli/org/template/lessons /cli/org/template/publish
/cli/org/template/release /cli/org/template/report /cli/org/template/retire /cli/org/template/setup
/cli/org/template/yank /cli/patterns/delete /cli/pipelines/publish /cli/plans/bind /cli/plans/comment
/cli/plans/decide /cli/plans/discover /cli/plans/drive-findings /cli/plans/drive-state /cli/plans/escalation
/cli/plans/log /cli/plans/orchestration-status /cli/plans/pointer /cli/plans/recalc /cli/plans/save-retro
/cli/plans/share /cli/plans/status /cli/plans/template-remove /cli/plans/template-save /cli/plans/unbind
/cli/plans/unshare /cli/plans/update /cli/pr/review /cli/pr/shepherd /cli/projects/comment-update
/cli/push-relay/live-activity /cli/push-relay/receipts /cli/push-relay/send /cli/replays/backfill
/cli/replays/backfill-stop /cli/replays/frame-admit /cli/replays/get /cli/replays/import /cli/replays/import-linked
/cli/replays/import-status /cli/replays/player-link /cli/replays/recordings /cli/replays/resolve
/cli/repo-flows/default-branch /cli/repo-flows/report /cli/repo-lease /cli/repo-lease/history /cli/review/disposition
/cli/review/edit /cli/review/rm /cli/review/send /cli/reviews/cancel /cli/reviews/claim /cli/reviews/done
/cli/reviews/renew /cli/reviews/retry /cli/reviews/start /cli/role/adopt /cli/role/autonomy /cli/role/follow
/cli/role/handoff /cli/role/handoff/settle /cli/role/icon/generate /cli/role/icon/set /cli/role/move /cli/role/split
/cli/role/trust /cli/role/tune /cli/role/unfollow /cli/screen-recordings/begin /cli/screen-recordings/uploaded
/cli/sessions/disown /cli/sessions/kill /cli/sessions/owners/set /cli/sessions/pass-up /cli/sessions/reparent
/cli/sharing/session/level /cli/sharing/team /cli/signal/add /cli/signal/diagnosis /cli/signal/merge /cli/signal/move
/cli/signal/show /cli/signal/split /cli/sources/create /cli/sources/get /cli/sources/remove /cli/sources/rotate-key
/cli/sources/update /cli/stable-context /cli/tasks/cancel /cli/tasks/claim /cli/tasks/complete
/cli/tasks/fail /cli/tasks/history /cli/tasks/pause /cli/tasks/renew-lease /cli/tasks/resume /cli/tasks/run
/cli/team-cli-floor/set /cli/team-cli-floor/tell-other-teams /cli/team-cli-floor/tell-release
/cli/teams/mappings/update /cli/terminal/input /cli/vault/create /cli/vault/read /cli/vault/upload /cli/vault/upsert
/cli/work/relate /cli/work/supersede /cli/work/unrelate /cli/work/unwait /cli/work/wait /cli/workflow-runs/admit
/cli/workflow-runs/cancel /cli/workflow-runs/ci-verdict /cli/workflow-runs/clear /cli/workflow-runs/gate
/cli/workflow-runs/get /cli/workflow-runs/graph /cli/workflow-runs/ingest /cli/workflow-runs/landing
/cli/workflow-runs/merge-proof /cli/workflow-runs/placement /cli/workflow-runs/poll-gate /cli/workflow-runs/pr
/cli/workflow-runs/progress /cli/workflow-runs/reask /cli/workflow-runs/rebase /cli/workflow-runs/respond-gate
/cli/workflow-runs/resume /cli/workflow-runs/review-verdict /cli/workflow-runs/set-primary
/cli/ci/post /cli/ci/runners /cli/ci/runners/set /cli/code-changes/drop /cli/code-changes/link /cli/code-changes/note
/cli/code-changes/replaced /cli/code-changes/resolve /cli/code-changes/switch /cli/code-changes/update
/cli/deploys/queue-finalize
/cli/vault/restrict /cli/workflow-runs/ask-landing
/cli/workflow-runs/move-branch /cli/workflow-runs/preparing
`.trim().split(/\s+/)),
};
