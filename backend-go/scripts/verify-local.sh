#!/bin/sh
set -eu

go_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$go_dir"
owned=false
cleanup() {
  if "$owned"; then node scripts/stack.mjs stop auth-test; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if ! node scripts/stack.mjs status auth-test >/dev/null; then
  owned=true
  # The queued-prompt regression holds one turn upstream to pin a second turn
  # in the queue across a prompt release. Use one interactive slot for this stack.
  CONVERSATION_WORKER_CONCURRENCY=1 SESSION_IDLE_TTL=6s SESSION_ABSOLUTE_TTL=24s node scripts/stack.mjs start auth-test
fi
if [ "${1:-}" != "--browser-only" ]; then
  TEST_DATABASE_URL=$(node --input-type=module -e "import { localConfig } from './scripts/local-config.mjs'; console.log(localConfig('auth-test').dsn)")
  TEST_REDIS_URL=$(node --input-type=module -e "import { localConfig } from './scripts/local-config.mjs'; console.log(localConfig('auth-test').origins.redis.replace(/^http/, 'redis'))")
  export TEST_DATABASE_URL TEST_REDIS_URL
  go test -race -count=1 ./...
  go vet ./...
  go build ./...
  admin_dir=$(node --input-type=module -e "import { workspace } from './scripts/local-config.mjs'; console.log(workspace('frontend/admin-vue'))")
  user_dir=$(node --input-type=module -e "import { workspace } from './scripts/local-config.mjs'; console.log(workspace('frontend/user'))")
  npm run typecheck --prefix "$admin_dir"
  npm run build --prefix "$admin_dir"
  npm run build --prefix "$user_dir"
fi
node scripts/verify-app-login.mjs
node scripts/verify-provider-credentials.mjs
node scripts/verify-prompt-context.mjs
