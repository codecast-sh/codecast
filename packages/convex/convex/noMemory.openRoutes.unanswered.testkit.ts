// The open routes the sweep does not get an answer from (noMemory.openRoutes.test.ts): the person's own call, with the body the
// sweep builds, ends in an error such as "Role not found" or an id of a table the sweep world has no row in. The sweep
// proves nothing about them. To take one off, seed the row it needs (noMemory.openRoutes.seeds.testkit.ts) or give it a
// body (ROUTE_BODIES). The test fails on an open route that is neither answered nor here, and on one here that is.
export const UNANSWERED = new Set(`
/cli/accounts/publish /cli/accounts/save /cli/agents/remove /cli/anchor/brief /cli/anchor/decommission
/cli/anchor/resolve /cli/anchor/wake /cli/artifacts/edit /cli/artifacts/email-unlock /cli/artifacts/identity
/cli/artifacts/manage /cli/artifacts/publish /cli/artifacts/rollback /cli/artifacts/unlock
/cli/artifacts/upload /cli/auth-request /cli/bookmark /cli/bookmark/delete /cli/calls/board
/cli/calls/bots/cancel /cli/calls/bots/send /cli/calls/frame-share /cli/calls/pin /cli/calls/pins
/cli/calls/unpin /cli/cap/bind /cli/cap/kit/publish /cli/cap/mode /cli/cap/resolve /cli/cap/toggle
/cli/cap/why /cli/cast/env-machine /cli/chains/remove /cli/chains/upsert /cli/changes/mark-deploy
/cli/chat/anchor-follow /cli/chat/message /cli/chat/open-dm /cli/chat/react /cli/chat/remove-agent
/cli/chat/reply /cli/chat/slack/dms /cli/chat/slack/map /cli/chat/slack/unlink /cli/chat/slack/update
/cli/chat/stop /cli/chat/thread /cli/checkouts /cli/checkouts/report /cli/ci/failures /cli/ci/lease/claim
/cli/ci/lease/enqueue /cli/ci/lease/finish /cli/ci/lease/heartbeat /cli/ci/lease/pending
/cli/ci/lease/register-pool /cli/ci/lease/release /cli/ci/log /cli/ci/record /cli/ci/request /cli/ci/show
/cli/claim-auth /cli/command-claim /cli/command-result /cli/connector/calls /cli/connector/capabilities
/cli/connector/do /cli/connector/read /cli/connector/refresh /cli/conversations/count
/cli/conversations/delete-by-path /cli/decide /cli/decisions/delete /cli/deploys/added-by
/cli/deploys/main-commits /cli/deploys/pause /cli/deploys/pause/grant /cli/deploys/pause/lift
/cli/deploys/pause/status /cli/deploys/rollback /cli/deploys/ship-pass /cli/deploys/target/request
/cli/deploys/targets /cli/deploys/targets/publish /cli/devices/claim-account /cli/docs/lab
/cli/email/unsubscribe /cli/enroll /cli/envs/cases/open /cli/envs/cases/page /cli/envs/cases/put /cli/envs/get
/cli/envs/held/open /cli/envs/held/page /cli/envs/held/put /cli/envs/link /cli/envs/record
/cli/envs/record-cases /cli/events/group /cli/events/issue /cli/events/set-status /cli/exchange-token
/cli/expectations/brief /cli/expectations/propose /cli/expectations/resolve /cli/expectations/show
/cli/flow/live/bar /cli/flow/live/hold /cli/flow/live/off /cli/flow/live/on /cli/flow/live/unhold
/cli/flows/versions /cli/goals/control /cli/heartbeat /cli/images/remove /cli/images/upload /cli/images/url
/cli/initiatives/add-project /cli/initiatives/create /cli/initiatives/post /cli/initiatives/record
/cli/initiatives/remove-project /cli/initiatives/report /cli/initiatives/update /cli/integrations/add-source
/cli/integrations/candidates /cli/integrations/remove-source /cli/integrations/sync
/cli/integrations/update-source /cli/labels/remove /cli/labels/rename /cli/line-tries/report
/cli/line/deploy/report /cli/line/deploy/request /cli/line/dissolve /cli/line/merge/check
/cli/line/merge/record /cli/line/requeue /cli/line/trial/answer /cli/line/trial/dispatch
/cli/line/trial/dispatch-set /cli/line/trial/drop /cli/line/trial/rebuild /cli/line/trial/recard
/cli/line/trial/rerun /cli/line/trial/run-target /cli/line/trial/runs /cli/line/trial/set
/cli/line/trial/spend /cli/line/trial/spend-add /cli/line/trial/spend-rm /cli/line/trial/sweep /cli/live/apply
/cli/live/checkpoint /cli/live/draft /cli/live/presence /cli/live/remote /cli/live/restore /cli/live/state-at
/cli/local-checkouts /cli/log /cli/log-batch /cli/mcp /cli/media/sign /cli/messages/cancel /cli/messages/send
/cli/messages/status /cli/metrics/create /cli/metrics/get /cli/metrics/points-rm /cli/metrics/query
/cli/metrics/redefine /cli/metrics/remove /cli/metrics/update /cli/model/call /cli/mods/finish-call
/cli/mods/get-call /cli/mods/local-report /cli/moments/claim /cli/moments/complete /cli/moments/freshness
/cli/moments/judged /cli/moments/publish /cli/oauth/register /cli/oauth/token /cli/org/assistant
/cli/org/proposal/decide /cli/org/proposal/decide-ask /cli/org/proposal/hire /cli/org/proposal/revise
/cli/org/propose /cli/org/reparent /cli/org/reparent-session /cli/org/role-managers /cli/org/scope
/cli/org/template/activate /cli/org/template/charter /cli/org/template/evidence /cli/org/template/get
/cli/org/template/instance /cli/org/template/instance-status /cli/org/template/learn/due
/cli/org/template/learn/pass /cli/org/template/learn/promote /cli/org/template/learn/rollout
/cli/org/template/learn/status /cli/org/template/lesson /cli/org/template/lesson-status
/cli/org/template/lessons /cli/org/template/publish /cli/org/template/release /cli/org/template/report
/cli/org/template/retire /cli/org/template/setup /cli/org/template/yank /cli/patterns/delete
/cli/pipelines/publish /cli/plans/bind /cli/plans/comment /cli/plans/decide /cli/plans/discover
/cli/plans/drive-findings /cli/plans/drive-state /cli/plans/escalation /cli/plans/log
/cli/plans/orchestration-status /cli/plans/pointer /cli/plans/recalc /cli/plans/save-retro /cli/plans/share
/cli/plans/status /cli/plans/template-remove /cli/plans/template-save /cli/plans/unbind /cli/plans/unshare
/cli/plans/update /cli/pr/review /cli/pr/shepherd /cli/projects/comment-update /cli/projects/outputs
/cli/push-relay/live-activity /cli/push-relay/receipts /cli/push-relay/send /cli/replays/backfill
/cli/replays/backfill-stop /cli/replays/frame-admit /cli/replays/get /cli/replays/import
/cli/replays/import-linked /cli/replays/import-status /cli/replays/player-link /cli/replays/recordings
/cli/replays/resolve /cli/repo-flows/default-branch /cli/repo-flows/report /cli/repo-lease
/cli/repo-lease/history /cli/review/disposition /cli/review/edit /cli/review/rm /cli/review/send
/cli/reviews/cancel /cli/reviews/claim /cli/reviews/done /cli/reviews/renew /cli/reviews/retry
/cli/reviews/start /cli/role/adopt /cli/role/autonomy /cli/role/follow /cli/role/handoff
/cli/role/handoff/settle /cli/role/icon/generate /cli/role/icon/set /cli/role/move /cli/role/split
/cli/role/trust /cli/role/tune /cli/role/unfollow /cli/screen-recordings/begin /cli/screen-recordings/uploaded
/cli/sessions/disown /cli/sessions/hibernate /cli/sessions/kill /cli/sessions/owners/set /cli/sessions/pass-up
/cli/sessions/reparent /cli/sharing/session/level /cli/sharing/team /cli/signal/add /cli/signal/diagnosis
/cli/signal/merge /cli/signal/move /cli/signal/show /cli/signal/split /cli/sources/create /cli/sources/get
/cli/sources/remove /cli/sources/rotate-key /cli/sources/update /cli/stable-context /cli/tasks/cancel
/cli/tasks/claim /cli/tasks/complete /cli/tasks/create /cli/tasks/fail /cli/tasks/history /cli/tasks/pause
/cli/tasks/renew-lease /cli/tasks/resume /cli/tasks/run /cli/tasks/update /cli/team-cli-floor/set
/cli/team-cli-floor/tell-other-teams /cli/team-cli-floor/tell-release /cli/teams/mappings/update
/cli/terminal/input /cli/vault/create /cli/vault/read /cli/vault/upload /cli/vault/upsert /cli/work/relate
/cli/work/supersede /cli/work/unrelate /cli/work/unwait /cli/work/wait /cli/workflow-runs/admit
/cli/workflow-runs/cancel /cli/workflow-runs/ci-verdict /cli/workflow-runs/clear /cli/workflow-runs/gate
/cli/workflow-runs/get /cli/workflow-runs/graph /cli/workflow-runs/ingest /cli/workflow-runs/landing
/cli/workflow-runs/merge-proof /cli/workflow-runs/placement /cli/workflow-runs/poll-gate /cli/workflow-runs/pr
/cli/workflow-runs/progress /cli/workflow-runs/reask /cli/workflow-runs/rebase /cli/workflow-runs/respond-gate
/cli/workflow-runs/resume /cli/workflow-runs/review-verdict /cli/workflow-runs/set-primary
`.trim().split(/\s+/));
