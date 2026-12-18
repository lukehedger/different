#!/usr/bin/env bash
# WorktreeCreate hook: create .claude/worktrees/<name> with a detached HEAD at
# origin/main. Sessions get no branch. Work goes straight to main.
#
# Claude Code reads the last line of stdout as the worktree path. All other
# output goes to stderr.
set -euo pipefail
exec 3>&1 1>&2

input=$(cat)
name=$(jq -r '.name // empty' <<<"$input")
cwd=$(jq -r '.cwd // empty' <<<"$input")

# Claude Code can put "/" in a worktree name. The directory name uses "+".
name=${name//\//+}
if [[ ! $name =~ ^[A-Za-z0-9._+-]+$ || $name == . || $name == .. ]]; then
  echo "worktree-create: invalid worktree name '$name'"
  exit 1
fi

# Find the main checkout, even when the hook runs inside another worktree.
common=$(git -C "${cwd:-.}" rev-parse --path-format=absolute --git-common-dir)
repo=$(dirname "$common")
dir="$repo/.claude/worktrees/$name"

# Reopening a name (e.g. `claude -w <name> --resume <id>`) reuses the worktree.
if [[ -e $dir ]]; then
  if [[ $(git -C "$dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) == "$common" ]]; then
    echo "worktree-create: reusing $dir"
    echo "$dir" >&3
    exit 0
  fi
  echo "worktree-create: $dir exists and is not a worktree of $repo"
  exit 1
fi

if ! git -C "$repo" fetch -q origin main; then
  git -C "$repo" rev-parse -q --verify origin/main >/dev/null || {
    echo "worktree-create: cannot fetch origin main. No origin/main is cached."
    exit 1
  }
  echo "worktree-create: fetch failed. Using the cached origin/main."
fi

git -C "$repo" worktree add -q --detach "$dir" origin/main
# Install dependencies. The Stop hook and the pre-push `bun verify` need them.
(cd "$dir" && bun install --frozen-lockfile)

echo "$dir" >&3
