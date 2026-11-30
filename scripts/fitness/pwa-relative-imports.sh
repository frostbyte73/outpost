# Rule (ADR 0002): the PWA has no bundler and self-hosts its fonts, so src/pwa/ JS imports only relative paths (never an npm package or a URL), and its HTML, CSS and service worker load nothing from an external URL: no <link>/<script> href/src, CSS @import/url(), or importScripts() pointing at http(s)://.
dq='"'
q="['$dq]"
nd="[^.'$dq]"
ext="(https?:)?//"
pat="^[[:space:]]*((import|export)[^/]*|[}][[:space:]]*)from[[:space:]]*$q$nd|^[[:space:]]*import[[:space:]]*$q$nd|import[(][[:space:]]*$q$nd"
imports=$(git ls-files -- 'src/pwa/*.js' 'src/pwa/*.mjs' | xargs -r grep -H -n -E "$pat")
tags=$(git ls-files -- 'src/pwa/*.html' | xargs -r grep -H -n -E "<(link|script)[^>]*[[:space:]](href|src)[[:space:]]*=[[:space:]]*$q?$ext")
css=$(git ls-files -- 'src/pwa/*.css' 'src/pwa/*.html' | xargs -r grep -H -n -E "@import[^;]*$ext|url[(][[:space:]]*$q?$ext")
sw=$(git ls-files -- 'src/pwa/*.js' | xargs -r grep -H -n -E "importScripts[(][^)]*$ext")
status=0
if [ -n "$imports" ]; then
  echo "non-relative imports in src/pwa/ (ADR 0002); vendor the code as a local module instead:" >&2
  echo "$imports" >&2
  status=1
fi
if [ -n "$tags$css$sw" ]; then
  echo "external URLs in src/pwa/ HTML, CSS or the service worker (ADR 0002); self-host the file under src/pwa/ instead:" >&2
  for h in "$tags" "$css" "$sw"; do
    test -n "$h" && echo "$h" >&2
  done
  status=1
fi
exit $status
