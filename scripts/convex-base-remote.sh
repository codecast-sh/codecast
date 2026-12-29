#!/bin/bash
# Prints the git remote whose main a Convex push must not be behind.
#
# A Convex push ships a whole-tree snapshot, so a tree behind the deployment's
# source of truth deletes newer functions (the 2026-07-15 outage). dev.sh, the
# gated pusher and deploy.sh all check freshness against <remote>/main. In a
# clone of a fork, `origin` is the fork, which can be hundreds of commits
# behind codecast-sh/codecast while the tree still looks "fresh" against it.
#
# Order: $CONVEX_FRESHNESS_REMOTE when set (a self-hosted deployment whose
# source of truth is your own repo), else the remote that fetches
# codecast-sh/codecast, else origin.
#
# With --repository it prints codecast-sh/codecast when that remote is it, in any
# spelling GitHub takes (case, .git, extra slashes), and nothing otherwise. A
# remote whose address cannot be read fails, since it might be codecast's:
# deploy.sh waits in that repository's line, so both ask this one question here.
cd "$(dirname "$0")" || exit 1
# Reads `git remote -v` lines, or a bare "<name> <url>", and prints the name of the first that fetches
# codecast-sh/codecast. A partial clone's lines go on after "(fetch)" with its filter: "[blob:none]".
codecast_remote() { awk '$3 != "(push)" && tolower($2) ~ /[:\/]codecast-sh\/+codecast(\.git)?\/*$/ { print $1; exit }'; }
REMOTE="${CONVEX_FRESHNESS_REMOTE:-$(git remote -v 2>/dev/null | codecast_remote)}"
REMOTE="${REMOTE:-origin}"
if [ "${1:-}" = "--repository" ]; then
    URL="$(git remote get-url "$REMOTE")" || exit 1
    [ -z "$(echo "$REMOTE $URL" | codecast_remote)" ] || echo "codecast-sh/codecast"
    exit 0
fi
echo "$REMOTE"
