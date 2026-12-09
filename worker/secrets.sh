#!/usr/bin/env bash
# Publish TURN credentials from ../local/turn.env as Worker secrets.
#
# Values deliberately go through STDIN: they do not become command-line
# arguments (which appear in `ps` and shell history), are not printed, and
# local/ is NOT mounted in the container — only the file contents cross the pipe.
#
#   ./secrets.sh            # publish
#   ./secrets.sh --dry-run  # show only which keys would be sent, without values
set -euo pipefail
cd "$(dirname "$0")"

ENV=../local/turn.env
[ -f "$ENV" ] || { echo "could not find $ENV" >&2; exit 1; }

chaves=$(grep -oE '^[A-Z_][A-Z0-9_]*(?==)' "$ENV" 2>/dev/null || grep -oE '^[A-Z_][A-Z0-9_]*=' "$ENV" | tr -d '=')
echo "keys in $ENV:"
printf '  %s\n' $chaves

if [ "${1:-}" = "--dry-run" ]; then
  echo "(dry-run: nothing sent)"
  exit 0
fi

echo "sending (values are not shown)..."
docker run --rm -i \
  -v "$PWD:/app" -w /app \
  -u "$(id -u):$(id -g)" \
  -e HOME=/app -e npm_config_cache=/tmp/npm \
  node:22-slim \
  npx wrangler secret bulk < "$ENV"
