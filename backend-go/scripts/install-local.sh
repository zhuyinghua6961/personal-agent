#!/bin/sh
set -eu

go_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
root_dir=$(dirname "$go_dir")
cd "$go_dir"
go mod download
for workspace in backend agent-runtime frontend/admin frontend/admin-vue frontend/user; do
  case "$workspace" in
    frontend/*) marker=vite/dist/node/index.js ;;
    *) marker=tsx/package.json ;;
  esac
  if [ -f "$root_dir/$workspace/node_modules/$marker" ]; then
    continue
  fi
  staged="$go_dir/.local/deps/$workspace"
  mkdir -p "$staged"
  rsync -a --exclude node_modules --exclude dist --exclude .env --exclude '.env.*' "$root_dir/$workspace/" "$staged/"
  npm ci --prefix "$staged"
done
if [ -d "$go_dir/.local/deps/frontend" ]; then
  for shared in agent-activity.ts dialog.ts session-activity.ts theme.ts toast.css toast.ts workspace.css; do
    cp "$root_dir/frontend/$shared" "$go_dir/.local/deps/frontend/"
  done
fi
