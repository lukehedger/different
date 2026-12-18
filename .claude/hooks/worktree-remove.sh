#!/usr/bin/env bash
# WorktreeRemove hook: remove a detached worktree only when no work would be
# lost. In a detached worktree, HEAD is the only ref that holds unpushed
# commits. The hook therefore requires HEAD to be on origin/main.
# `git worktree remove` runs without --force, so uncommitted changes and
# untracked files also block removal.
#
# Claude Code keeps the worktree when the hook exits non-zero and the directory
# still exists.
set -euo pipefail
exec 1>&2

path=$(jq -r '.worktree_path // empty')
[[ -n $path ]] || {
  echo "worktree-remove: no worktree_path in hook input"
  exit 1
}
[[ -e $path ]] || exit 0

common=$(git -C "$path" rev-parse --path-format=absolute --git-common-dir)
gitdir=$(git -C "$path" rev-parse --path-format=absolute --git-dir)
if [[ $gitdir == "$common" ]]; then
  echo "worktree-remove: $path is the main checkout. Not removing it."
  exit 1
fi
repo=$(dirname "$common")

# A failed fetch leaves a stale origin/main. A stale ref can only make the
# check stricter, so the hook carries on.
git -C "$repo" fetch -q origin main || echo "worktree-remove: fetch failed. Checking against the cached origin/main."

if ! git -C "$path" merge-base --is-ancestor HEAD origin/main; then
  echo "worktree-remove: $path has commits not on origin/main. Not removing it."
  echo "Push them with 'git push origin HEAD:main', or remove the worktree by hand."
  exit 1
fi

git -C "$repo" worktree remove "$path"
