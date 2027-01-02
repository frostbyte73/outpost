# Rule (docs/design/decision-sequences.md D1): each action below sends its drafts as decision sequences, so its SKILL.md frontmatter declares outpost.decision: sequence. tests/unit/decision-sequence-fitness.test.ts checks the daemon refuses their drafts without decisions[].
actions="project/plan project/design project/elaborate design/mockups meta/orchestrate code/spec code/plan code/post-pr-review code/triage-pr-comments"
status=0
for a in $actions; do
  f="actions/$a/SKILL.md"
  if ! test -f "$f" || ! awk '
    NR == 1 && $0 != "---" { done = 1; exit 1 }
    NR > 1 && $0 == "---" { done = 1; exit found ? 0 : 1 }
    /^[^[:space:]]/ { inOutpost = ($0 ~ /^outpost:[[:space:]]*$/) }
    inOutpost && /^  decision: sequence[[:space:]]*$/ { found = 1 }
    END { if (!done) exit 1 }
  ' "$f"; then
    echo "$f: missing outpost.decision: sequence in its frontmatter" >&2
    status=1
  fi
done
exit $status
