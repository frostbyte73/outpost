# Rule: src/host/ imports nothing daemon-side (src/db, src/work, src/routes, src/storage, src/daemon.ts); the session host must outlive daemon restarts and code changes there.
hits=$(git ls-files -- 'src/host/*.ts' | xargs -r awk -v q="'" '
function resolve(file, s,   dir, n, parts, out, m, i, r) {
  if (s !~ /^\./) return s
  dir = file
  sub(/\/[^\/]*$/, "", dir)
  n = split(dir "/" s, parts, "/")
  m = 0
  for (i = 1; i <= n; i++) {
    if (parts[i] == "." || parts[i] == "") continue
    if (parts[i] == "..") { if (m > 0) m--; continue }
    out[++m] = parts[i]
  }
  r = ""
  for (i = 1; i <= m; i++) r = r (i > 1 ? "/" : "") out[i]
  return r
}
BEGIN { spec = "(from|import)[[:space:]]*[(]?[[:space:]]*[" q "\"][^" q "\"]+[" q "\"]" }
/^[[:space:]]*(\/\/|\*|\/\*)/ { next }
{
  rest = $0
  while (match(rest, spec)) {
    s = substr(rest, RSTART, RLENGTH)
    rest = substr(rest, RSTART + RLENGTH)
    sub("^[^" q "\"]*[" q "\"]", "", s)
    sub("[" q "\"]$", "", s)
    if (resolve(FILENAME, s) ~ /^src\/(db|work|routes|storage)(\/|$)|^src\/daemon(\.js|\.ts)?$/) print FILENAME ":" FNR ": " s
  }
}')
if [ -n "$hits" ]; then
  echo "src/host/ must not import daemon-side modules:" >&2
  echo "$hits" >&2
  exit 1
fi
exit 0
