# Rule (ADR 0004): every actions/<category>/<name>/ has SKILL.md, input.schema.json and output.schema.json, in one of the seven categories.
dirs=$(git ls-files -- actions | awk -F/ 'NF >= 4 && !seen[$2 "/" $3]++ { print $1 "/" $2 "/" $3 }')
bad=$(git ls-files -- actions | awk -F/ 'NF == 3 || (NF >= 4 && $2 !~ /^(read|write|code|meta|design|arch|project)$/)')
missing=""
for d in $dirs; do
  for f in SKILL.md input.schema.json output.schema.json; do
    test -f "$d/$f" || missing="$missing $d/$f"
  done
done
status=0
if [ -n "$bad" ]; then
  echo "action files outside actions/<category>/<name>/ or in an unknown category (ADR 0004):" >&2
  echo "$bad" >&2
  status=1
fi
if [ -n "$missing" ]; then
  echo "action dirs missing a required file (ADR 0004):" >&2
  for m in $missing; do echo "$m" >&2; done
  status=1
fi
exit $status
