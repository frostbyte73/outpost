# Rule (ADR 0003): no new files at the src/ root; backend code goes in a cluster subdir.
hits=$(git ls-files -- src | awk -F/ 'NF == 2 && $2 !~ /^(config|daemon|env-file|mcp-server|push-keys|push-sender|push-subscriptions|server|tailscale)\.ts$/')
if [ -n "$hits" ]; then
  echo "files at the src/ root outside the ADR 0003 list; move them into a cluster under src/:" >&2
  echo "$hits" >&2
  exit 1
fi
exit 0
