#!/usr/bin/env bash
# Run wrangler through Docker: pnpm is broken on this machine and npm is absent.
#
# Use Debian, not Alpine: workerd uses glibc and "wrangler dev" fails with
# ENOENT on musl.
#
# Mount the entire repository, not just worker/: wrangler.toml points assets to
# ../public, which exists only if the parent is visible inside the container.
#
# HOME deliberately points to worker/, so wrangler credentials stay in
# worker/.config (ignored by Git) instead of the real HOME.
#
#   ./wrangler.sh login
#   ./wrangler.sh deploy
#   ./wrangler.sh dev --port 8787
set -euo pipefail
cd "$(dirname "$0")"
REPO="$(cd .. && pwd)"

exec docker run --rm -it \
  --network host \
  -v "$REPO:/repo" -w /repo/worker \
  -u "$(id -u):$(id -g)" \
  -e HOME=/repo/worker -e npm_config_cache=/tmp/npm \
  node:22-slim \
  npx wrangler "$@"
