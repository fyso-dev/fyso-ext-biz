#!/usr/bin/env bash
# The one open issue that says the rolling `canary` branch needs a person (canary-sync.yml, the
# same script as agentic-framework's): opened or updated while a problem lasts, closed by the next
# run that does not have it.
#
#   scripts/canary-issue.sh open  <title> <body-file>   create it, or replace its body and comment
#   scripts/canary-issue.sh close <title> <comment>      close it when it is open; else nothing
#
# Issues carry the label `canary`, created when missing. Uses gh with GH_TOKEN and GH_REPO.
set -euo pipefail

action=${1:-} title=${2:-}
[[ "$title" =~ ^[A-Za-z0-9:\ ,.-]+$ ]] || { echo "usage: canary-issue.sh open|close <title> <body-file|comment>" >&2; exit 2; }
label=canary

# The open issue with exactly this title, if any.
number=$(gh issue list --state open --label "$label" --limit 100 --json number,title \
  --jq ".[] | select(.title == \"$title\") | .number" | head -n 1)

case "$action" in
  open)
    body=${3:?body file}
    if [ -n "$number" ]; then
      gh issue edit "$number" --body-file "$body"
      gh issue comment "$number" --body "Seen again: ${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}"
    else
      gh label create "$label" --color FBCA04 --description "The rolling canary integration branch" --force
      gh issue create --title "$title" --label "$label" --body-file "$body"
    fi ;;
  close)
    comment=${3:?comment}
    if [ -n "$number" ]; then gh issue close "$number" --comment "$comment"; fi ;;
  *)
    echo "usage: canary-issue.sh open|close <title> <body-file|comment>" >&2
    exit 2 ;;
esac
