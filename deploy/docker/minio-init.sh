#!/bin/sh
set -eu

: "${MINIO_ROOT_USER:?}" "${MINIO_ROOT_PASSWORD:?}" "${OBJECT_STORAGE_URL:?}" \
  "${OBJECT_STORAGE_BUCKET:?}" "${OBJECT_STORAGE_ACCESS_KEY:?}" "${OBJECT_STORAGE_SECRET_KEY:?}"
if [ "$MINIO_ROOT_USER" = "$OBJECT_STORAGE_ACCESS_KEY" ]; then
  printf '%s\n' 'MinIO root and application users must be different.' >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export MC_CONFIG_DIR="$work"
client=${MINIO_CLIENT:-mc}
"$client" alias set storage "$OBJECT_STORAGE_URL" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
"$client" mb --ignore-existing "storage/$OBJECT_STORAGE_BUCKET"
"$client" anonymous set none "storage/$OBJECT_STORAGE_BUCKET"
cat > "$work/policy.json" <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],"Resource":["arn:aws:s3:::${OBJECT_STORAGE_BUCKET}/avatars/*","arn:aws:s3:::${OBJECT_STORAGE_BUCKET}/files/*"]}]}
EOF
"$client" admin policy create storage personal-agent-objects "$work/policy.json"
"$client" admin user add storage "$OBJECT_STORAGE_ACCESS_KEY" "$OBJECT_STORAGE_SECRET_KEY"
# A repeated attach returns an error when the mapping already exists.
if ! "$client" admin policy attach storage personal-agent-objects --user "$OBJECT_STORAGE_ACCESS_KEY"; then
  "$client" admin policy entities storage --policy personal-agent-objects --json |
    grep -Fq "\"$OBJECT_STORAGE_ACCESS_KEY\""
fi
