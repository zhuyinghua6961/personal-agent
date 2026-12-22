#!/usr/bin/env bash
set -euo pipefail

changed_paths=$(mktemp)
trap 'rm -f "$changed_paths"' EXIT
# Compare the exact merge checkout to its base. Treat renames as delete + add
# so moving a runtime input into docs still tests the original component.
git diff --no-renames --name-only -z HEAD^1 HEAD -- > "$changed_paths"

application=false
web=false
table=false
deployment=false
desktop=false
while IFS= read -r -d '' path; do
  case "$path" in
    desktop/README.md|AGENTS.md|DESIGN.md|PRODUCT.md|README.md|.impeccable/surfaces/*.md|\
    docs/*.md|docs/*.png|docs/*.webp|docs/evidence/*.json|docs/evidence/*.jsonl|\
    agent-runtime/README.md|backend-go/README.md|backend/README.md|backend/src/features/*/README.md|\
    deploy/docker/README.md|deploy/keycloak/README.md|frontend/admin-vue/README.md|\
    frontend/admin/README.md|frontend/user/src/features/announcements/README.md)
      ;;
    backend-go/internal/timeouts/defaults.env)
      application=true
      table=true
      deployment=true
      ;;
    backend-go/*|agent-runtime/*|backend/*)
      application=true
      ;;
    desktop/*)
      desktop=true
      ;;
    frontend/admin-vue/*|frontend/user/*|frontend/dialog.ts|frontend/session-activity.ts|\
    frontend/theme.ts|frontend/toast.css|frontend/toast.ts|frontend/workspace.css)
      web=true
      desktop=true
      deployment=true
      ;;
    table-worker/*|deploy/docker/table-worker.Dockerfile)
      table=true
      ;;
    deploy/docker/{gateway.Dockerfile,verify-gateway.sh}|deploy/docker/nginx/*)
      deployment=true
      ;;
    *)
      # Shared configuration, CI and paths with unknown dependencies run everything.
      application=true
      web=true
      table=true
      deployment=true
      desktop=true
      ;;
  esac
done < "$changed_paths"

printf 'application=%s\nweb=%s\ntable=%s\ndeployment=%s\ndesktop=%s\n' "$application" "$web" "$table" "$deployment" "$desktop" | tee -a "$GITHUB_OUTPUT"
