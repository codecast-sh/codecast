// Every /cli/ route that neither reads other sessions nor writes memory: the
// other half of the table in noMemory.ts (MEMORY_ROUTES). noMemory.guard.test.ts
// fails on a route in neither, so whoever adds a route says which it is. A
// route here may touch one session (its own task, its own comment); it does not
// hand an agent another session's words or leave a note for later sessions.
//
// POST routes are listed by path, GET routes as GET:path.
export const OPEN_CLI_ROUTES = `
GET:/cli/a/* GET:/cli/data.js GET:/cli/email/unsubscribe GET:/cli/mcp GET:/cli/motion.js GET:/cli/player.js
GET:/cli/public/repo/* GET:/cli/replays/chunk GET:/cli/replays/player GET:/cli/share/call/audio
GET:/cli/share/call/video GET:/cli/v1/team/sessions /cli/accounts/continue-blocked /cli/accounts/publish
/cli/accounts/recovery-status /cli/accounts/restamp-park /cli/accounts/save /cli/accounts/switch /cli/agents/get
/cli/agents/list /cli/agents/remove /cli/agents/resolve /cli/agents/upsert /cli/alert /cli/anchor/brief
/cli/anchor/channels /cli/anchor/create /cli/anchor/decommission /cli/anchor/link-channel /cli/anchor/list
/cli/anchor/resolve /cli/anchor/say /cli/anchor/say-chat /cli/anchor/unlink-channel /cli/anchor/wake
/cli/artifacts/attach /cli/artifacts/comment /cli/artifacts/data /cli/artifacts/delete /cli/artifacts/edit
/cli/artifacts/email-unlock /cli/artifacts/identity /cli/artifacts/list /cli/artifacts/manage /cli/artifacts/publish
/cli/artifacts/rollback /cli/artifacts/state /cli/artifacts/unlock /cli/artifacts/upload /cli/artifacts/view
/cli/auth-request /cli/blame/resolve /cli/bookmark /cli/bookmark/delete /cli/brief/edit /cli/brief/get
/cli/browser/frame /cli/browser/pane-offer /cli/calls/board /cli/calls/bots/cancel /cli/calls/bots/list
/cli/calls/bots/send /cli/calls/frame-share /cli/calls/get /cli/calls/hold /cli/calls/list /cli/calls/pin
/cli/calls/pins /cli/calls/recordings /cli/calls/unpin /cli/cap/bind /cli/cap/bindings /cli/cap/consents
/cli/cap/kit/adoptions /cli/cap/kit/applied /cli/cap/kit/list /cli/cap/kit/publish /cli/cap/kit/remove
/cli/cap/kit/upload-url /cli/cap/kit/version /cli/cap/mode /cli/cap/resolve /cli/cap/status /cli/cap/surfaces
/cli/cap/toggle /cli/cap/unbind /cli/cap/why /cli/cast/anthropic/* /cli/cast/env-machine /cli/chains/get
/cli/chains/list /cli/chains/remove /cli/chains/resolve /cli/chains/upsert /cli/changes/mark-deploy
/cli/chat/add-agents /cli/chat/anchor-follow /cli/chat/archive /cli/chat/channels /cli/chat/create-channel
/cli/chat/lines-since /cli/chat/mark-read /cli/chat/message /cli/chat/open-dm /cli/chat/people /cli/chat/react
/cli/chat/read /cli/chat/remove-agent /cli/chat/reply /cli/chat/search /cli/chat/send /cli/chat/slack/channels
/cli/chat/slack/dms /cli/chat/slack/link /cli/chat/slack/map /cli/chat/slack/people /cli/chat/slack/status
/cli/chat/slack/unlink /cli/chat/slack/update /cli/chat/stop /cli/chat/thread /cli/checkouts /cli/checkouts/report
/cli/ci/failures /cli/ci/gate /cli/ci/lease/claim /cli/ci/lease/enqueue /cli/ci/lease/finish /cli/ci/lease/heartbeat
/cli/ci/lease/pending /cli/ci/lease/register-pool /cli/ci/lease/release /cli/ci/log /cli/ci/record /cli/ci/request
/cli/ci/show /cli/claim-auth /cli/command-claim /cli/command-result /cli/connector/calls /cli/connector/capabilities
/cli/connector/do /cli/connector/read /cli/connector/refresh /cli/conversations/count
/cli/conversations/delete-by-path /cli/decide /cli/decide/answer /cli/decide/comment /cli/decide/escalate
/cli/decide/pass-to /cli/decide/read /cli/decide/readers /cli/decide/recommend /cli/decide/show /cli/decide/stale
/cli/decisions/delete /cli/deploys/added-by /cli/deploys/get /cli/deploys/main-commits /cli/deploys/pause
/cli/deploys/pause/grant /cli/deploys/pause/lift /cli/deploys/pause/status /cli/deploys/rollback
/cli/deploys/ship-pass /cli/deploys/target/for-deploy /cli/deploys/target/request /cli/deploys/targets
/cli/deploys/targets/poll /cli/deploys/targets/publish /cli/devices/claim-account /cli/docs/comment /cli/docs/delete
/cli/docs/get /cli/docs/lab /cli/docs/list /cli/docs/search /cli/docs/share /cli/docs/unshare /cli/email/unsubscribe
/cli/enroll /cli/entities/type /cli/envs/cases/log /cli/envs/cases/open /cli/envs/cases/page /cli/envs/cases/put
/cli/envs/get /cli/envs/goal-levels /cli/envs/held/log /cli/envs/held/open /cli/envs/held/page /cli/envs/held/put
/cli/envs/link /cli/envs/list /cli/envs/record /cli/envs/record-cases /cli/envs/standings /cli/events/group
/cli/events/groups /cli/events/issue /cli/events/list /cli/events/set-status /cli/exchange-token
/cli/expectations/brief /cli/expectations/propose /cli/expectations/resolve /cli/expectations/show /cli/flow/live/bar
/cli/flow/live/hold /cli/flow/live/off /cli/flow/live/on /cli/flow/live/show /cli/flow/live/unhold /cli/flows/retire
/cli/flows/versions /cli/fork /cli/goals/brief /cli/goals/control /cli/goals/set /cli/goals/show /cli/heartbeat
/cli/images/owned /cli/images/remove /cli/images/upload /cli/images/upload-url /cli/images/url /cli/imsg/access
/cli/imsg/event /cli/imsg/send /cli/ingest/* /cli/ingest/replay-sign/* /cli/initiatives/add-project
/cli/initiatives/create /cli/initiatives/get /cli/initiatives/list /cli/initiatives/post /cli/initiatives/record
/cli/initiatives/remove-project /cli/initiatives/report /cli/initiatives/update /cli/integrations/add-source
/cli/integrations/candidates /cli/integrations/connect-token /cli/integrations/connect-url
/cli/integrations/disconnect /cli/integrations/list /cli/integrations/remove-source /cli/integrations/sources
/cli/integrations/sync /cli/integrations/update-source /cli/intent/verify /cli/keys/get /cli/keys/set
/cli/labels/clear /cli/labels/create /cli/labels/list /cli/labels/remove /cli/labels/rename /cli/labels/set
/cli/line-tries/report /cli/line/deploy/report /cli/line/deploy/request /cli/line/deploy/stage /cli/line/dissolve
/cli/line/fixloop/cursor /cli/line/fixloop/record /cli/line/fixloop/summary /cli/line/merge/check
/cli/line/merge/record /cli/line/problem-cost /cli/line/profile/publish /cli/line/requeue /cli/line/trial/answer
/cli/line/trial/cards /cli/line/trial/dispatch /cli/line/trial/dispatch-set /cli/line/trial/drop
/cli/line/trial/projects /cli/line/trial/rebuild /cli/line/trial/recard /cli/line/trial/rerun
/cli/line/trial/run-target /cli/line/trial/runs /cli/line/trial/set /cli/line/trial/spend /cli/line/trial/spend-add
/cli/line/trial/spend-rm /cli/line/trial/sweep /cli/live/access /cli/live/apply /cli/live/checkpoint /cli/live/draft
/cli/live/elements /cli/live/leave /cli/live/presence /cli/live/remote /cli/live/restore /cli/live/state-at
/cli/live/versions /cli/local-checkouts /cli/log /cli/log-batch /cli/mail/archive /cli/mail/draft /cli/mail/ls
/cli/mail/read /cli/mail/reply /cli/mail/search /cli/mail/send /cli/main-red/open /cli/mcp /cli/mcp/add /cli/mcp/call
/cli/mcp/calls /cli/mcp/describe /cli/mcp/key /cli/mcp/list /cli/mcp/refresh /cli/mcp/remove /cli/mcp/set-tools
/cli/mcp/tools /cli/me/emails /cli/media/sign /cli/messages/cancel /cli/messages/send /cli/messages/status
/cli/metrics/backfill /cli/metrics/create /cli/metrics/get /cli/metrics/list /cli/metrics/points-rm /cli/metrics/query
/cli/metrics/redefine /cli/metrics/remove /cli/metrics/update /cli/model/budget /cli/model/call /cli/mods/call
/cli/mods/claim-calls /cli/mods/finish-call /cli/mods/get-call /cli/mods/get-version /cli/mods/guide /cli/mods/list
/cli/mods/local /cli/mods/local-device /cli/mods/local-report /cli/mods/log /cli/mods/logs /cli/mods/publish-state
/cli/mods/push /cli/mods/remove /cli/mods/rollback /cli/mods/secret-set /cli/mods/secrets /cli/mods/set-enabled
/cli/mods/versions /cli/moments/claim /cli/moments/complete /cli/moments/freshness /cli/moments/judged
/cli/moments/publish /cli/moments/rejudge /cli/moments/retry /cli/moments/rulings /cli/oauth/register /cli/oauth/token
/cli/objects/create /cli/objects/get /cli/objects/kinds /cli/objects/list /cli/objects/update /cli/orchestration/emit
/cli/orchestration/events /cli/org/analysis-inputs /cli/org/apply-decision /cli/org/assistant /cli/org/create
/cli/org/health /cli/org/loose /cli/org/person /cli/org/person/set /cli/org/proposal /cli/org/proposal/accept-all
/cli/org/proposal/decide /cli/org/proposal/decide-ask /cli/org/proposal/hire /cli/org/proposal/revise
/cli/org/proposal/withdraw /cli/org/proposals /cli/org/propose /cli/org/reparent /cli/org/reparent-person
/cli/org/reparent-session /cli/org/reset /cli/org/retire /cli/org/role-managers /cli/org/roles /cli/org/scope
/cli/org/staff /cli/org/template/activate /cli/org/template/catalog /cli/org/template/charter
/cli/org/template/evidence /cli/org/template/get /cli/org/template/instance /cli/org/template/instance-status
/cli/org/template/instances /cli/org/template/learn/due /cli/org/template/learn/pass /cli/org/template/learn/promote
/cli/org/template/learn/rollout /cli/org/template/learn/status /cli/org/template/learning
/cli/org/template/learning/set /cli/org/template/lesson /cli/org/template/lesson-status /cli/org/template/lessons
/cli/org/template/publish /cli/org/template/release /cli/org/template/report /cli/org/template/retire
/cli/org/template/setup /cli/org/template/yank /cli/org/tree /cli/org/update /cli/org/where /cli/patterns/delete
/cli/pipelines /cli/pipelines/publish /cli/plans/bind /cli/plans/comment /cli/plans/create /cli/plans/decide
/cli/plans/discover /cli/plans/drive-findings /cli/plans/drive-state /cli/plans/escalation /cli/plans/get
/cli/plans/list /cli/plans/log /cli/plans/log/unread /cli/plans/orchestration-status /cli/plans/pointer
/cli/plans/recalc /cli/plans/save-retro /cli/plans/share /cli/plans/snippet /cli/plans/status /cli/plans/telemetry
/cli/plans/template-remove /cli/plans/template-save /cli/plans/templates /cli/plans/unbind /cli/plans/unshare
/cli/plans/update /cli/pr/auto-merge /cli/pr/close /cli/pr/comment /cli/pr/draft /cli/pr/edit /cli/pr/events
/cli/pr/ls /cli/pr/merge /cli/pr/notes /cli/pr/reopen /cli/pr/resolve /cli/pr/review /cli/pr/reviewers
/cli/pr/shepherd /cli/pr/show /cli/pr/threads /cli/pr/threads/resolve /cli/pr/threads/unresolve /cli/pr/update-branch
/cli/priorities/check /cli/priorities/close /cli/priorities/correct /cli/priorities/correction-delete
/cli/priorities/create /cli/priorities/done /cli/priorities/history /cli/priorities/link /cli/priorities/list
/cli/priorities/merge /cli/priorities/milestone /cli/priorities/move /cli/priorities/notes-seen /cli/priorities/rename
/cli/priorities/restore /cli/priorities/run /cli/priorities/session-move /cli/priorities/session-not-this
/cli/priorities/set /cli/priorities/set-aside /cli/priorities/show /cli/priorities/snooze /cli/priorities/step
/cli/priorities/tell /cli/progress/append /cli/progress/latest /cli/progress/replay /cli/projects/comment-update
/cli/projects/context /cli/projects/create /cli/projects/get /cli/projects/list /cli/projects/outputs
/cli/projects/post /cli/projects/set-session /cli/projects/timeline /cli/projects/update /cli/projects/updates
/cli/push-relay/live-activity /cli/push-relay/receipts /cli/push-relay/send /cli/release/sweep /cli/replays/backfill
/cli/replays/backfill-stop /cli/replays/frame-admit /cli/replays/get /cli/replays/import /cli/replays/import-linked
/cli/replays/import-status /cli/replays/list /cli/replays/player-link /cli/replays/recordings /cli/replays/resolve
/cli/replays/search /cli/repo-flows/default-branch /cli/repo-flows/report /cli/repo-lease /cli/repo-lease/history
/cli/repo-lease/place /cli/review/add /cli/review/disposition /cli/review/edit /cli/review/list /cli/review/rm
/cli/review/send /cli/reviews/cancel /cli/reviews/claim /cli/reviews/done /cli/reviews/renew /cli/reviews/retry
/cli/reviews/start /cli/reviews/status /cli/role/adopt /cli/role/authority /cli/role/autonomy /cli/role/caps
/cli/role/create /cli/role/follow /cli/role/handoff /cli/role/handoff/settle /cli/role/icon /cli/role/icon/generate
/cli/role/icon/set /cli/role/limits /cli/role/line /cli/role/line/merge /cli/role/line/set /cli/role/move
/cli/role/pause /cli/role/provision /cli/role/reports /cli/role/restart /cli/role/resume /cli/role/retire
/cli/role/self /cli/role/split /cli/role/trust /cli/role/tune /cli/role/unfollow /cli/role/update /cli/role/wake
/cli/route /cli/screen-recordings/begin /cli/screen-recordings/uploaded /cli/session/ack /cli/session/unread
/cli/sessions/advise /cli/sessions/command-results /cli/sessions/dim /cli/sessions/dismiss /cli/sessions/disown
/cli/sessions/hibernate /cli/sessions/kill /cli/sessions/originator /cli/sessions/own /cli/sessions/owners
/cli/sessions/owners/apply /cli/sessions/owners/set /cli/sessions/pass-up /cli/sessions/phone-handoff
/cli/sessions/pin /cli/sessions/queue /cli/sessions/rename /cli/sessions/reparent /cli/sessions/restart
/cli/sessions/resume /cli/sessions/retire /cli/sessions/share /cli/sessions/state/get /cli/sessions/state/set
/cli/sessions/switch /cli/sessions/undismiss /cli/sessions/unpin /cli/sharing/delete /cli/sharing/impact
/cli/sharing/overview /cli/sharing/rule /cli/sharing/rule/remove /cli/sharing/session /cli/sharing/session/level
/cli/sharing/sessions /cli/sharing/stats /cli/sharing/sync /cli/sharing/team /cli/ship/run /cli/signal/add
/cli/signal/diagnosis /cli/signal/judge-defects /cli/signal/ls /cli/signal/merge /cli/signal/move /cli/signal/show
/cli/signal/split /cli/sources/create /cli/sources/get /cli/sources/list /cli/sources/remove /cli/sources/rotate-key
/cli/sources/update /cli/spawn /cli/stable-context /cli/stack/add /cli/stack/create /cli/stack/ls /cli/stack/policy
/cli/stack/remove /cli/stack/reorder /cli/stack/show /cli/suggestion-profile /cli/sync-settings
/cli/sync-settings/update /cli/tasks/cancel /cli/tasks/claim /cli/tasks/complete /cli/tasks/create /cli/tasks/due
/cli/tasks/fail /cli/tasks/history /cli/tasks/list /cli/tasks/pause /cli/tasks/renew-lease /cli/tasks/resolve
/cli/tasks/resume /cli/tasks/run /cli/tasks/update /cli/team-cli-floor/fleet /cli/team-cli-floor/forced
/cli/team-cli-floor/lower /cli/team-cli-floor/set /cli/team-cli-floor/tell-other-teams
/cli/team-cli-floor/tell-release /cli/team/focus /cli/teams /cli/teams/mappings /cli/teams/mappings/update
/cli/teams/projects /cli/terminal/clipboard /cli/terminal/frame /cli/terminal/input /cli/terminal/pane
/cli/terminal/watch /cli/text/me /cli/text/send /cli/vault/ask-first /cli/vault/create /cli/vault/events
/cli/vault/fulfill /cli/vault/list /cli/vault/read /cli/vault/redaction-values /cli/vault/redaction-version
/cli/vault/refresh /cli/vault/register /cli/vault/request /cli/vault/restore /cli/vault/rm /cli/vault/rotate
/cli/vault/show /cli/vault/touch-id /cli/vault/update /cli/vault/upload /cli/vault/upload-url /cli/vault/upsert
/cli/vault/versions /cli/whoami /cli/work/claim /cli/work/comment /cli/work/context /cli/work/create /cli/work/dep
/cli/work/evidence /cli/work/get /cli/work/heartbeat /cli/work/list /cli/work/page /cli/work/promote /cli/work/relate
/cli/work/resume /cli/work/snippet /cli/work/spawn /cli/work/stranded /cli/work/supersede /cli/work/undep
/cli/work/unrelate /cli/work/unwait /cli/work/update /cli/work/wait /cli/workflow-runs/admit
/cli/workflow-runs/by-external /cli/workflow-runs/cancel /cli/workflow-runs/ci-verdict /cli/workflow-runs/clear
/cli/workflow-runs/create /cli/workflow-runs/gate /cli/workflow-runs/get /cli/workflow-runs/graph
/cli/workflow-runs/ingest /cli/workflow-runs/landing /cli/workflow-runs/list /cli/workflow-runs/live-on-device
/cli/workflow-runs/merge-proof /cli/workflow-runs/placement /cli/workflow-runs/poll-gate /cli/workflow-runs/pr
/cli/workflow-runs/progress /cli/workflow-runs/reask /cli/workflow-runs/rebase /cli/workflow-runs/respond-gate
/cli/workflow-runs/resume /cli/workflow-runs/review-verdict /cli/workflow-runs/set-primary /cli/workflows/line-version
/cli/workflows/list /cli/workflows/pool /cli/workflows/upsert /cli/workflows/workspace-facts
`;
