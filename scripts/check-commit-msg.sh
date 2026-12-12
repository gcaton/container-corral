#!/usr/bin/env bash
# Validates a commit message against Conventional Commits 1.0.
# Usage: check-commit-msg.sh <file-with-message>   (or message on stdin)
set -euo pipefail
msg="$( { [ $# -gt 0 ] && cat "$1" || cat; } | sed '/^#/d')"
subject="$(printf '%s\n' "$msg" | head -n1)"
types='feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert'
re="^(${types})(\([a-z0-9._/-]+\))?!?: [^ ].{0,99}$"
# Let git's own merge/revert/fixup subjects through.
if [[ "$subject" =~ ^(Merge|Revert\ \"|fixup!|squash!|amend!) ]]; then exit 0; fi
if [[ ! "$subject" =~ $re ]]; then
  cat >&2 <<MSG
✖ Commit subject is not a Conventional Commit:
    $subject
  Expected: <type>(<optional scope>)!: <description>   (≤ 100 chars total)
  Types: ${types//|/, }
  e.g. feat(ui): show container health status
MSG
  exit 1
fi
if [ "$(printf '%s\n' "$msg" | sed -n 2p)" != "" ]; then
  echo "✖ Leave a blank line between the subject and the body." >&2; exit 1
fi
