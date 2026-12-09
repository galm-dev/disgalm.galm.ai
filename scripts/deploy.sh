#!/usr/bin/env bash
# Deploy the Worker (and the UI in public/) from master only. GitHub Actions
# runs this (the "deploy" job in ci.yml) after tests on each push to master.
# On a local machine the script explains that deployment happens on push.
#
# Refuse if the commit is no longer the tip of origin/master (the newer push
# will deploy), or production serves an index.html outside master's history
# (deploying now would undo a deployment from another branch). Run tests first
# and verify production afterward.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
erro() { echo "deployment refused: $*" >&2; exit 1; }
hash() { shasum -a 256 | cut -c1-64; }

[ "${GITHUB_ACTIONS:-}" = true ] ||
  erro "deployment runs on GitHub Actions: merge into master and push (the CI deploy job publishes)"

git fetch -q origin master
if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/master)" ]; then
  echo "origin/master is already at $(git rev-parse --short origin/master): that push will deploy"
  exit 0
fi

prod=$(curl -fsS https://disgalm.galm.ai/ | hash)
achado=""
for c in $(git rev-list -n 300 HEAD -- public/index.html); do
  [ "$(git show "$c:public/index.html" | hash)" = "$prod" ] && { achado=$c; break; }
done
[ -n "$achado" ] || erro "production serves an index.html outside master's history (deployment from another branch?). Merge that branch into master first."
echo "current production: $(git log -1 --format='%h %s' "$achado")"

node --test tests/*.test.js >/dev/null || erro "tests failed (run npm test)"

(cd worker && npm ci --no-fund --no-audit && ./node_modules/.bin/wrangler deploy)

# The edge takes a few seconds to serve the new assets.
esperado=$(git show HEAD:public/index.html | hash)
for _ in $(seq 24); do
  [ "$(curl -fsS "https://disgalm.galm.ai/?deploy=$(git rev-parse --short HEAD)" | hash)" = "$esperado" ] && {
    echo "production = $(git log -1 --format='%h %s')"; exit 0; }
  sleep 5
done
erro "deployed, but production does not serve master's index.html after 2 min"
