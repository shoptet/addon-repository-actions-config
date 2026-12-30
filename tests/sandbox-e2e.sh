#!/bin/bash
# On-demand end-to-end check against the sandbox addon repositories, through
# their own workflow runs — and therefore against whatever ref of this
# repository their callers pin (normally @main). A diagnostic, not a gate.
#
# Run by .github/workflows/sandbox-e2e.yml. It changes the sandboxes: it
# dispatches a build and closes and reopens the fixture pull request.
# Requires: bash, gh, ruby (yaml); GH_TOKEN, SANDBOX_REPO, SANDBOX_REF,
# SANDBOX_WORKFLOW, FIXTURE_REPO, FIXTURE_BRANCH.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
if [ -z "${GH_TOKEN:-}" ]; then
  echo "::error::The SANDBOX_E2E_TOKEN repository secret is not set. Add a token with access to the sandbox repositories (see README, 'Regression suite')."
  exit 1
fi
: "${SANDBOX_REPO:?}" "${SANDBOX_REF:?}" "${SANDBOX_WORKFLOW:?}" "${FIXTURE_REPO:?}" "${FIXTURE_BRANCH:?}"
POLL_SECONDS="${POLL_SECONDS:-10}"

TMP=$(mktemp -d)
closed_pr=""
cleanup() {
  if [ -n "$closed_pr" ]; then
    gh pr reopen "$closed_pr" -R "$FIXTURE_REPO" ||
      echo "::error::Could not reopen $FIXTURE_REPO#$closed_pr — reopen it by hand."
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() {
  # stderr: wait_for_run is called in a command substitution
  echo "::error::$1" >&2
  exit 1
}

# What this repository calls the gate job and its reconcile step — read from the
# workflow so a rename cannot make the assertion below match nothing.
names=$(ruby -Eutf-8 -ryaml -e '
job = YAML.load_file(ARGV[0]).fetch("jobs").fetch("review")
steps = job.fetch("steps").select { |s| s["uses"].to_s.start_with?("actions/github-script@") }
abort "The review job no longer has exactly one github-script step — update tests/sandbox-e2e.sh." unless steps.size == 1
puts job.fetch("name"), steps[0].fetch("name")
' "$ROOT/.github/workflows/checks.workflow.yml")
REVIEW_JOB=${names%%$'\n'*}
RECONCILE_STEP=${names#*$'\n'}

latest_run() { # repo branch event -> highest run id, 0 when there is none
  gh run list -R "$1" --branch "$2" --event "$3" --limit 20 --json databaseId \
    --jq 'map(.databaseId) | max // 0'
}

wait_for_run() { # repo branch event previous-id -> id of the newer, completed run
  local id=0 status=""
  for _ in $(seq 1 30); do
    id=$(latest_run "$1" "$2" "$3")
    [ "$id" -gt "$4" ] && break
    sleep "$POLL_SECONDS"
  done
  [ "$id" -gt "$4" ] || fail "No new $3 run appeared in $1 on $2."
  for _ in $(seq 1 120); do
    status=$(gh run view "$id" -R "$1" --json status --jq .status)
    [ "$status" = "completed" ] && { echo "$id"; return; }
    sleep "$POLL_SECONDS"
  done
  fail "Run $id in $1 did not complete in time."
}

echo "=== Build: $SANDBOX_REPO@$SANDBOX_REF"
before=$(latest_run "$SANDBOX_REPO" "$SANDBOX_REF" workflow_dispatch)
gh workflow run "$SANDBOX_WORKFLOW" -R "$SANDBOX_REPO" --ref "$SANDBOX_REF"
run=$(wait_for_run "$SANDBOX_REPO" "$SANDBOX_REF" workflow_dispatch "$before")
conclusion=$(gh run view "$run" -R "$SANDBOX_REPO" --json conclusion --jq .conclusion)
[ "$conclusion" = "success" ] || fail "Build run $run in $SANDBOX_REPO concluded '$conclusion', expected success."
gh run download "$run" -R "$SANDBOX_REPO" --dir "$TMP/artifacts" || fail "Build run $run has no artifact."
for pattern in '*.min.js' '*.min.css'; do
  [ -n "$(find "$TMP/artifacts" -type f -name "$pattern" -size +0)" ] ||
    fail "The build artifact of run $run holds no non-empty $pattern file."
done
echo "PASS: build succeeded and produced an artifact"

echo "=== PR gate: $FIXTURE_REPO ($FIXTURE_BRANCH)"
pr=$(gh pr list -R "$FIXTURE_REPO" --head "$FIXTURE_BRANCH" --state open --json number --jq '.[0].number // empty')
[ -n "$pr" ] || fail "No open pull request from $FIXTURE_BRANCH in $FIXTURE_REPO."
# the fixture pull request is re-checked by closing and reopening it: both
# events run the gate, and the second run is the one asserted on
before=$(latest_run "$FIXTURE_REPO" "$FIXTURE_BRANCH" pull_request)
closed_pr="$pr"
gh pr close "$pr" -R "$FIXTURE_REPO"
closed_run=$(wait_for_run "$FIXTURE_REPO" "$FIXTURE_BRANCH" pull_request "$before")
gh pr reopen "$pr" -R "$FIXTURE_REPO"
closed_pr=""
run=$(wait_for_run "$FIXTURE_REPO" "$FIXTURE_BRANCH" pull_request "$closed_run")
# the fixture violates the rules on purpose: the gate has to have failed in the
# reconcile step, i.e. on findings, not on a broken install or a linter crash
verdict=$(REVIEW_JOB="$REVIEW_JOB" RECONCILE_STEP="$RECONCILE_STEP" gh run view "$run" -R "$FIXTURE_REPO" --json jobs \
  --jq '[.jobs[] | select(.name | endswith("/ " + env.REVIEW_JOB)) | .steps[] | select(.name == env.RECONCILE_STEP) | .conclusion] | join(",")')
[ "$verdict" = "failure" ] ||
  fail "Run $run in $FIXTURE_REPO: step '$RECONCILE_STEP' of job '$REVIEW_JOB' concluded '${verdict:-not run}', expected failure."
echo "PASS: the gate blocked the fixture pull request"
