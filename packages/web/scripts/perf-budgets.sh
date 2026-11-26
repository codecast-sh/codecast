#!/usr/bin/env bash
# The exact counts behind the perf benches (packages/web/perf/README.md): a
# warm conversation switch fetches no history, the 5,000-session inbox draws a
# bounded list and a heartbeat re-renders none of it, a long diff opens in one
# commit with no layout read. Counts, so a slow machine passes the same as a
# fast one; it only takes longer.
#
# First the code editor's budgets (perf/README.md, "Editor"), each a test:
#   typingAllFeatures   typing in a 5,000-line file with vim, a language server,
#                       the git gutter, blame and the agent layer commits React
#                       zero times and writes no store; a warm tab switch shows
#                       the file in the same task
#   idleNetwork         a burst of agent saves is one file-table write and one
#                       git status; a hidden page asks the daemon nothing; a
#                       file no editor holds is never read again
#   blame feature       one blame request in flight per editor, none hidden
#   buffers             30 tabs with large files stay inside the buffer bounds
#   codeEditorChunk     the main bundle reaches no CodeMirror module
#   contentOnlyHmr      a save sends the 900 KB stylesheet to open tabs only
#                       when it adds a class
set -euo pipefail
cd "$(dirname "$0")/.."
bun test --isolate --timeout 120000 \
  components/code/__tests__/typingAllFeatures.mount.test.tsx \
  components/code/__tests__/typingContract.mount.test.tsx \
  lib/code/__tests__/idleNetwork.mount.test.ts \
  lib/code/blame/__tests__/feature.mount.test.ts \
  lib/code/__tests__/buffers.test.ts \
  lib/code/workspace/quickOpen.test.ts \
  lib/__tests__/codeEditorChunk.guard.test.ts \
  plugins/contentOnlyHmr.test.ts \
  plugins/tailwindWorker.test.ts
exec bun perf/budgets.ts
