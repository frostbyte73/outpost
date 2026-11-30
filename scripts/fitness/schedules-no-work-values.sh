# Rule (ADR 0003): src/schedules/ imports only types from src/work/; the engine reaches it by injection in wiring.ts.
dq='"'
hits=$(git ls-files -- 'src/schedules/*.ts' | xargs -r grep -H -n -E "(from|import[(])[[:space:]]*['$dq](\.\./)+work/" | grep -v -E ':[0-9]+:[[:space:]]*import type ')
if [ -n "$hits" ]; then
  echo "src/schedules/ takes values from src/work/ (ADR 0003); inject them through wiring.ts, or use a one-line import type:" >&2
  echo "$hits" >&2
  exit 1
fi
exit 0
