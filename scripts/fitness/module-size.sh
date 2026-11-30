# Rule (ADR 0003): no source file under src/ passes 1000 lines; the files already past it stay under their own cap.
hits=$(git ls-files -- 'src/*.ts' 'src/*.js' 'src/*.mjs' | xargs -r wc -l | awk '
BEGIN {
  cap["src/work/engine.ts"] = 4000
  cap["src/pwa/components/diff-overlay/index.js"] = 2000
  cap["src/daemon.ts"] = 1800
  cap["src/routes/actions.ts"] = 1200
  cap["src/pwa/components/tool-use-tile.js"] = 1200
  cap["src/git/worktree-manager.ts"] = 1100
  cap["src/pwa/app.js"] = 1100
  cap["src/pwa/components/session-view/index.js"] = 1100
  cap["src/permissions/write-shape.ts"] = 1100
}
$2 != "total" {
  limit = ($2 in cap) ? cap[$2] : 1000
  if ($1 + 0 > limit) print $2 ": " $1 " lines, cap " limit
}')
if [ -n "$hits" ]; then
  echo "source files over their line cap (ADR 0003); split the file, never raise the cap:" >&2
  echo "$hits" >&2
  exit 1
fi
exit 0
