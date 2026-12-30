# Rule (ADR 0007): durable records go through src/db/store.ts; only these modules may import a write from node:fs.

# db/: outpost.db, its .bak-<version> copies, cp-holder-id; runtime/: transcripts, event logs, CLI configs, ~/.claude links, the acp-agents.json record; screenshot/: renderer, fonts, tiles
dirs='src/db/ src/runtime/ src/permissions/screenshot/'

modules=$(grep -v -e '^#' -e '^$' <<'EOF'
# worktrees and their index.json
src/git/worktree-manager.ts
# envelopes: spawn-time copies a session reads
src/work/envelope.ts
src/schedules/schedule-envelope.ts
src/routes/schedule-edits.ts
src/work/work-queue.ts
# uploads: session attachments
src/session/attachments.ts
src/session/session-store.ts
# installed actions, their staging dir, action-bundles.json and the action builder's envelope
src/actions/bundle-sync.ts
src/actions/install.ts
src/actions/repo-copy.ts
src/routes/actions.ts
src/storage/action-revisions-store.ts
# eval scratch
src/eval/replay-hook.ts
src/eval/replay-runner.ts
# temp files under tmpdir(), and the file body of a write draft the user approved
src/eval/run-output.ts
src/git/worktree-snapshot.ts
src/work/write-draft.ts
# session host: host.secret and a stale host.sock
src/host/paths.ts
EOF
)

writers=$(git ls-files -- 'src/*.ts' | grep -v -e '^src/pwa/' -e '\.test\.ts$' | xargs -r awk -v q="'" '
BEGIN {
  quote = "[" q "\"]"
  fs = quote "(node:)?fs(/promises)?" quote
  names = "writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|rename|renameSync|rm|rmSync|unlink|unlinkSync|cp|cpSync|copyFile|copyFileSync|symlink|symlinkSync|link|linkSync|write|writeSync|truncate|truncateSync|promises|default"
  named = "[{,[:space:]](" names ")([[:space:]]|,|:|}|$)"
  whole = "^[[:space:]]*import[[:space:]]+([*]|[A-Za-z_$][A-Za-z0-9_$]*[[:space:]]*(,|from))"
  call = "(require|import)[[:space:]]*[(][[:space:]]*" fs
}
FNR == 1 { inimp = 0 }
/^[[:space:]]*(\/\/|\*|\/\*)/ { next }
/^[[:space:]]*import[[:space:]]/ && !/^[[:space:]]*import[[:space:]]+type[[:space:]]/ { inimp = 1; stmt = "" }
inimp {
  stmt = stmt " " $0
  if ($0 ~ ("from[[:space:]]*" quote) || $0 ~ /;[[:space:]]*$/) {
    inimp = 0
    if (stmt ~ ("from[[:space:]]*" fs) && (stmt ~ named || stmt ~ whole)) print FILENAME
  }
}
$0 ~ call && ($0 ~ named || $0 !~ /[{]/) { print FILENAME }
' | sort -u)

allowed() {
  for d in $dirs; do
    case "$1" in "$d"*) return 0 ;; esac
  done
  printf '%s\n' "$modules" | grep -qxF "$1"
}

status=0
bad=$(printf '%s\n' "$writers" | while read -r f; do [ -n "$f" ] && ! allowed "$f" && echo "$f"; done)
if [ -n "$bad" ]; then
  echo "modules that write files outside the ADR 0007 list; keep durable records in src/db/store.ts, or add the module to scripts/fitness/no-state-files.sh with its reason:" >&2
  echo "$bad" >&2
  status=1
fi
stale=$(printf '%s\n' "$modules" | while read -r f; do printf '%s\n' "$writers" | grep -qxF "$f" || echo "$f"; done)
if [ -n "$stale" ]; then
  echo "stale entries in scripts/fitness/no-state-files.sh; remove them:" >&2
  echo "$stale" >&2
  status=1
fi
exit $status
