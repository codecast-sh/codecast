# Edits CI? (.codecast/flows/change.cast, on the way to Land): CI cannot vouch for a change to CI itself, so a person
# decides whether it lands, as the pull request path's Why a person asks (decision qd74qyp). What counts as CI is the
# workflows, codecast's own config, and `[line] ci_paths` as the default branch's line.toml names them, never the
# change's own copy.
#   exit 0  the change edits none of it: Land
#   exit 1  it does: stdout is the card's question, and Decide asks the person
# Decide's approval comes back here on its way to Land (the placement before Land takes every way into it), and passes.
case "$sent_back_from" in ci_decide*) echo "A person approved this change to CI."; exit 0;; esac
wt="$(cast ws path $worktree 2>/dev/null)"
if [ -z "$wt" ] || ! cd "$wt" 2>/dev/null; then
  echo "This change could not be read on this machine (the run has no worktree here), so whether it edits CI is not known: a person decides whether it lands."
  exit 1
fi
base=$diff_base
files="$(git diff --name-only --no-renames "${base:-origin/$default_branch}...HEAD")" || { echo "What this change touches could not be read, so whether it edits CI is not known: a person decides whether it lands."; exit 1; }
profile="$(git show "origin/$default_branch:.codecast/line.toml" 2>/dev/null)"
hit="$(FILES="$files" PROFILE="$profile" bun -e '
  let paths = [];
  try { paths = Bun.TOML.parse(process.env.PROFILE ?? "").line?.ci_paths ?? []; } catch {}
  const globs = [".github/**", ".codecast/**", ...paths].map((p) => new Bun.Glob(p));
  for (const f of (process.env.FILES ?? "").split("\n").filter(Boolean)) if (globs.some((g) => g.match(f))) console.log(f);
')"
[ -z "$hit" ] && { echo "This change edits no CI file."; exit 0; }
cast task comment "$task_id" "This change edits CI, so CI can't vouch for it: a person decides whether it lands." -t review >/dev/null 2>&1
printf 'This change edits CI, so CI cannot vouch for it. Approve to land it on %s, revise to send a note to its session, or drop it.\n\nThe CI files it changes:\n' "$default_branch"
printf '%s\n' "$hit" | sed 's/^/- `/; s/$/`/'
exit 1
