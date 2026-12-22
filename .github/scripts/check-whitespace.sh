#!/usr/bin/env bash
# Whitespace and conflict-marker gate for the commits under review. A bare
# `git diff --check` compares the worktree with the index, which is empty on a
# fresh checkout. History before the range is never re-checked.
#
# CSM_WS_EVENT           push | pull_request
# CSM_WS_BEFORE          commit the pushed ref pointed at before (push)
# CSM_WS_DEFAULT_BRANCH  fallback base for new or force-pushed branches
set -euo pipefail

event="${CSM_WS_EVENT:-}"
before="${CSM_WS_BEFORE:-}"
default_ref="refs/remotes/origin/${CSM_WS_DEFAULT_BRANCH:-main}"
head="$(git rev-parse HEAD)"
base=""

if [ "$event" = pull_request ] && git rev-parse -q --verify 'HEAD^2' >/dev/null; then
  # The PR checkout is a merge commit whose first parent is the base branch.
  base="$(git rev-parse 'HEAD^1')"
elif [[ -n "$before" && ! "$before" =~ ^0+$ ]] && git cat-file -e "$before^{commit}" 2>/dev/null; then
  base="$(git merge-base "$before" HEAD || true)"
elif git rev-parse -q --verify "$default_ref" >/dev/null; then
  base="$(git merge-base "$default_ref" HEAD || true)"
fi

# No usable range: check at least the tip commit (the whole tree for a root commit).
if [ -z "$base" ] || [ "$base" = "$head" ]; then
  base="$(git rev-parse -q --verify 'HEAD^1' || git hash-object -t tree /dev/null)"
fi

git diff --check "$base" HEAD
# Uncommitted changes left behind by earlier steps.
git diff --check
