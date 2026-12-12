#!/usr/bin/env bash
# Merge main into the rolling integration branch `canary`, as .github/workflows/canary-sync.yml
# runs it (the same script as agentic-framework's, its D114). The checkout must be `canary` with
# full history and the base fetched. It never pushes.
#
#   scripts/canary-sync.sh [base]          base: default origin/main
#
# Environment (optional):
#   CANARY_REGENERATE_PATHS    space-separated path prefixes of committed build output (such as a
#                              built panel bundle). When the only conflicts are under them, they are
#                              rebuilt with CANARY_REGENERATE_COMMAND and committed, instead of failing.
#   CANARY_REGENERATE_COMMAND  the build that writes them (run with bash from the repository root).
#   CANARY_REPORT              where to write the conflict report (markdown); default .canary-report.md
#
# Prints key=value lines, also appended to $GITHUB_OUTPUT when set:
#   status=merged|up-to-date|conflict   revision=<canary commit>   main=<base commit>   regenerated=true|false
set -euo pipefail

base=${1:-origin/main}
report=${CANARY_REPORT:-.canary-report.md}
main=$(git rev-parse --verify "$base^{commit}")
short=$(git rev-parse --short "$main")
status=merged regenerated=false

out() {
  printf '%s\n' "$@"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then printf '%s\n' "$@" >> "$GITHUB_OUTPUT"; fi
}

# Every conflicting path is under one of the regeneration prefixes.
only_generated() {
  local file prefix hit
  [ -n "${CANARY_REGENERATE_PATHS:-}" ] && [ -n "${CANARY_REGENERATE_COMMAND:-}" ] || return 1
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    hit=false
    for prefix in $CANARY_REGENERATE_PATHS; do
      case "$file" in "$prefix"*) hit=true ;; esac
    done
    "$hit" || return 1
  done <<< "$1"
}

if git merge-base --is-ancestor "$main" HEAD; then
  status=up-to-date
elif ! git merge --no-ff --no-edit -m "Merge main ($short) into canary" "$main" >&2; then
  conflicts=$(git diff --name-only --diff-filter=U)
  if [ -n "$conflicts" ] && only_generated "$conflicts"; then
    # Build output has no meaningful merge: take one side, rebuild it from the merged sources.
    echo "canary-sync: only generated files conflict; regenerating them" >&2
    while IFS= read -r file; do
      git checkout --theirs -- "$file" 2>/dev/null || git rm -q --cached -- "$file"
    done <<< "$conflicts"
    if bash -c "$CANARY_REGENERATE_COMMAND" >&2; then
      for prefix in $CANARY_REGENERATE_PATHS; do git add -A -- "$prefix"; done
    fi
    if [ -z "$(git diff --name-only --diff-filter=U)" ] && git commit -q --no-edit >&2; then
      regenerated=true
    else
      git merge --abort
      status=conflict
    fi
  else
    git merge --abort
    status=conflict
  fi
  if [ "$status" = conflict ]; then
    {
      echo "Merging \`main\` at $main into \`canary\` conflicts, so \`canary\` was not updated and nothing was tested or published from it."
      echo
      echo "Conflicting files:"
      echo
      while IFS= read -r file; do [ -z "$file" ] || echo "- \`$file\`"; done <<< "$conflicts"
      echo
      echo "Resolve it by hand, then push \`canary\`; the next sync closes this issue:"
      echo
      echo '```sh'
      echo 'git fetch origin && git switch canary && git pull --ff-only'
      echo "git merge --no-ff $main"
      echo '# resolve, commit, then: git push origin canary'
      echo '```'
      if [ -n "${GITHUB_RUN_ID:-}" ]; then
        echo
        echo "Run: ${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}/actions/runs/$GITHUB_RUN_ID"
      fi
    } > "$report"
  fi
fi

out "status=$status" "revision=$(git rev-parse HEAD)" "main=$main" "regenerated=$regenerated"
