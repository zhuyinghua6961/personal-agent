#!/bin/sh
set -eu

go_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$go_dir"
owned_profiles=""
cleanup() {
  for profile in $owned_profiles; do
    node scripts/stack.mjs stop "$profile"
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for profile in go-test ts-test; do
  if ! node scripts/stack.mjs status "$profile" >/dev/null; then
    owned_profiles="$owned_profiles $profile"
  fi
  node scripts/stack.mjs start "$profile"
done
node scripts/parity.test.mjs
node scripts/verify-existing.mjs
TEST_DATABASE_URL=$(node --input-type=module -e "import { localConfig } from './scripts/local-config.mjs'; console.log(localConfig('go-test').dsn)")
export TEST_DATABASE_URL
go test -race -count=1 -v ./...
go vet ./...
go build ./...
