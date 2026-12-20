#!/bin/sh
set -eu

deploy_dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
fixture=$(mktemp -d)
network="personal-agent-gateway-test-$$"
container="personal-agent-gateway-test-$$"
cleanup() {
    if docker container inspect "$container" >/dev/null 2>&1; then
        docker container rm -f "$container" >/dev/null
    fi
    if docker network inspect "$network" >/dev/null 2>&1; then
        docker network rm "$network" >/dev/null
    fi
    rm -r "$fixture"
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
    -keyout "$fixture/internal-key.pem" -out "$fixture/internal-fullchain.pem" 2>/dev/null
cp "$fixture/internal-key.pem" "$fixture/public-key.pem"
cp "$fixture/internal-fullchain.pem" "$fixture/public-fullchain.pem"
cat > "$fixture/runtime.conf" <<'NGINX'
server {
    listen 3001;
    client_max_body_size 0;
    location = /internal/v1/model-config/capabilities { return 204; }
    location ~ ^/internal/v1/llm/(stream|summary|skill-analysis|context|vision|intent|follow-up-questions)$ { return 204; }
    location ~ ^/internal/v1/builtin-tools/(ocr|search|fetch|asr)$ { return 204; }
    location / { return 404; }
}
server {
    listen 3000;
    client_max_body_size 0;
    location = /internal/v1/builtin-tools/credential { return 204; }
    location = /internal/v1/model-calls { return 204; }
    location = /v1/speech/transcriptions { return 204; }
    location = /v1/public/conversation-share { return 204; }
    location = /v1/public/conversation-share/files/1 { return 204; }
    location = /v1/me { return 204; }
    location = /download { return 204; }
    location = /download/desktop { return 204; }
    location = /v1/admin/billing/price-sync/runs { return 204; }
    location = /v1/attachments/drafts { return 204; }
    location = /v1/conversations/1/files/1 { return 204; }
    location = /v1/events { return 204; }
    location = /v1/admin/conversation-trace-events { return 204; }
    location / { return 404; }
}
NGINX

mkdir -p "$fixture/user/assets"
cp "$deploy_dir/../../frontend/user/public/assets/theme-start.js" "$fixture/user/assets/theme-start.js"
printf '%s\n' '<!doctype html><title>Share fixture</title>' > "$fixture/user/share.html"

docker network create "$network" >/dev/null
docker run -d --name "$container" --network "$network" --network-alias runtime --network-alias api \
    -e PUBLIC_USER_HOST=localhost -e PUBLIC_SHARE_HOST=share.test \
    -v "$deploy_dir/../../backend-go/internal/timeouts/defaults.env:/etc/nginx/timeout-defaults.env:ro" \
    -v "$deploy_dir/nginx/15-timeouts.envsh:/docker-entrypoint.d/15-timeouts.envsh:ro" \
    -v "$deploy_dir/nginx/personal-agent.conf.template:/etc/nginx/templates/default.conf.template:ro" \
    -v "$deploy_dir/nginx:/etc/nginx/snippets:ro" \
    -v "$fixture:/etc/nginx/tls:ro" \
    -v "$fixture/user:/usr/share/nginx/user:ro" \
    -v "$fixture/runtime.conf:/etc/nginx/conf.d/runtime.conf:ro" \
    -p 127.0.0.1::8443 -p 127.0.0.1::443 nginx:1.28-alpine >/dev/null

internal=$(docker port "$container" 8443/tcp)
public=$(docker port "$container" 443/tcp)
route=/internal/v1/model-config/capabilities
status() {
    curl --noproxy '*' -ksS --max-time 3 -H 'Host: localhost' -X "$2" -o /dev/null -w '%{http_code}' "https://$1$route"
}
for attempt in 1 2 3 4 5 6 7 8 9 10; do
    internal_status=$(status "$internal" POST 2>/dev/null) && [ "$internal_status" = 204 ] && break
    sleep 1
done
if [ "$internal_status" != 204 ] || [ "$(status "$public" POST)" != 404 ]; then
    docker logs "$container"
    printf 'Internal capabilities route returned %s, expected 204 and public 404\n' "$internal_status" >&2
    exit 1
fi
printf '%s\n' 'PASS capabilities route is forwarded internally and returns 404 publicly'
route=/internal/v1/model-calls
[ "$(status "$internal" POST)" = 204 ] && [ "$(status "$public" POST)" = 404 ]
printf '%s\n' 'PASS model call ingestion is forwarded internally and returns 404 publicly'
route=/internal/v1/llm/follow-up-questions
internal_status=$(status "$internal" POST)
public_status=$(status "$public" POST)
if [ "$internal_status" != 204 ] || [ "$public_status" != 404 ]; then
    printf 'Follow-up questions route returned internal %s and public %s, expected 204 and 404\n' "$internal_status" "$public_status" >&2
    exit 1
fi
printf '%s\n' 'PASS follow-up questions are forwarded internally and return 404 publicly'
for tool in credential ocr search fetch asr; do
    route=/internal/v1/builtin-tools/$tool
    method=POST
    if [ "$tool" = credential ]; then method=GET; fi
    if [ "$(status "$internal" "$method")" != 204 ] || [ "$(status "$public" "$method")" != 404 ]; then
        docker logs "$container"
        printf 'Unexpected gateway status for %s\n' "$route" >&2
        exit 1
    fi
    printf 'PASS %s is forwarded internally and returns 404 publicly\n' "$route"
done

truncate -s 8388608 "$fixture/asr.bin"
post_status() {
    curl --noproxy '*' -ksS --max-time 10 -H 'Host: localhost' -o /dev/null -w '%{http_code}' "$@"
}
[ "$(post_status --data-binary "@$fixture/asr.bin" "https://$internal/internal/v1/builtin-tools/asr")" = 204 ]
[ "$(post_status -F "file=@$fixture/asr.bin" "https://$public/v1/speech/transcriptions")" = 204 ]
truncate -s 8404993 "$fixture/asr.bin"
[ "$(post_status --data-binary "@$fixture/asr.bin" "https://$internal/internal/v1/builtin-tools/asr")" = 413 ]
[ "$(post_status -F "file=@$fixture/asr.bin" "https://$public/v1/speech/transcriptions")" = 413 ]
printf '%s\n' 'PASS the internal and public ASR gateways route 8 MiB uploads and enforce body limits'

truncate -s 5242880 "$fixture/context.bin"
for endpoint in stream summary skill-analysis; do
    path=/internal/v1/llm/$endpoint
    [ "$(post_status --data-binary "@$fixture/context.bin" "https://$internal$path")" = 204 ]
    [ "$(post_status --data-binary "@$fixture/context.bin" "https://$public$path")" = 413 ]
    route=$path
    [ "$(status "$public" POST)" = 404 ]
done
[ "$(post_status --data-binary "@$fixture/context.bin" "https://$internal/internal/v1/llm/context")" = 413 ]
truncate -s 16777217 "$fixture/context.bin"
[ "$(post_status --data-binary "@$fixture/context.bin" "https://$internal/internal/v1/llm/stream")" = 413 ]
printf '%s\n' 'PASS long stream, summary and skill analysis requests use the internal 16 MiB boundary'

route=/internal/v1/llm/vision
[ "$(status "$internal" POST)" = 204 ]
[ "$(status "$public" POST)" = 404 ]
truncate -s 4210688 "$fixture/vision.bin"
[ "$(post_status --data-binary "@$fixture/vision.bin" "https://$internal$route")" = 204 ]
truncate -s 4210689 "$fixture/vision.bin"
[ "$(post_status --data-binary "@$fixture/vision.bin" "https://$internal$route")" = 413 ]
printf '%s\n' 'PASS vision is internal-only and accepts the Runtime image body limit'
route=/internal/v1/llm/intent
[ "$(status "$public" POST)" = 404 ]
truncate -s 1048576 "$fixture/intent.bin"
[ "$(post_status --data-binary "@$fixture/intent.bin" "https://$internal$route")" = 204 ]
truncate -s 1048577 "$fixture/intent.bin"
[ "$(post_status --data-binary "@$fixture/intent.bin" "https://$internal$route")" = 413 ]
printf '%s\n' 'PASS intent accepts bounded multi-file metadata internally'

share_status() {
    curl --noproxy '*' -ksS --max-time 3 -H "Host: $1" -o /dev/null -w '%{http_code}' "https://$public$2"
}
for host in localhost share.test; do
    [ "$(share_status "$host" /s)" = 200 ]
    [ "$(share_status "$host" /share.html)" = 404 ]
    [ "$(share_status "$host" /assets/theme-start.js)" = 200 ]
    bootstrap_headers=$(curl --noproxy '*' -ksS --max-time 3 -H "Host: $host" -D - -o /dev/null "https://$public/assets/theme-start.js")
    printf '%s\n' "$bootstrap_headers" | awk 'tolower($0) ~ /^cache-control: no-cache/ { found=1 } END { exit !found }'
    [ "$(share_status "$host" /v1/public/conversation-share)" = 204 ]
    [ "$(share_status "$host" /v1/public/conversation-share/files/1)" = 204 ]
    headers=$(curl --noproxy '*' -ksS --max-time 3 -H "Host: $host" -D - -o /dev/null "https://$public/s")
    printf '%s\n' "$headers" | awk 'tolower($0) ~ /^cache-control: no-store/ { found=1 } END { exit !found }'
    printf '%s\n' "$headers" | awk 'tolower($0) ~ /^content-security-policy:.*frame-ancestors/ { found=1 } END { exit !found }'
done
[ "$(share_status localhost /download)" = 204 ]
[ "$(share_status localhost '/download?versionCode=1')" = 204 ]
[ "$(share_status share.test /download)" = 404 ]
[ "$(share_status localhost '/download/desktop?platform=darwin&arch=arm64&versionCode=1')" = 204 ]
[ "$(share_status share.test /download/desktop)" = 404 ]
[ "$(share_status localhost /v1/me)" = 204 ]
[ "$(share_status share.test /v1/me)" = 404 ]
[ "$(share_status share.test /v1/admin/conversation-share-settings)" = 404 ]
route=/v1/admin/billing/price-sync/runs
[ "$(status "$public" POST)" = 204 ]
[ "$(share_status share.test "$route")" = 404 ]
[ "$(share_status share.test /v1/public/conversation-share/not-a-route)" = 404 ]
printf '%s\n' 'PASS the public share host serves the isolated share page and API'


for route in /v1/attachments/drafts /v1/conversations/1/files/1 /v1/events /v1/admin/conversation-trace-events; do
    [ "$(status "$public" GET)" = 204 ]
done
rendered=$(docker exec "$container" nginx -T 2>/dev/null)
assert_read_timeout() {
    if ! printf '%s\n' "$rendered" | awk -v location="$1" -v timeout="$2" '
        index($0, location " {") { in_route=1; next }
        in_route && $1=="proxy_read_timeout" && $2==timeout ";" { found=1 }
        $1=="}" { in_route=0 }
        END { exit !found }
    '; then
        printf 'Missing proxy_read_timeout %s for %s\n' "$2" "$1" >&2
        exit 1
    fi
}
assert_read_timeout '^/internal/v1/llm/(stream|skill-analysis)$' 620s
assert_read_timeout '= /internal/v1/builtin-tools/asr' 320s
assert_read_timeout '= /v1/speech/transcriptions' 440s
assert_read_timeout '^/v1/(attachments/drafts|conversations/[^/]+/files)$' 250s
assert_read_timeout '= /v1/events' 60s
assert_read_timeout '= /v1/admin/conversation-trace-events' 60s
assert_read_timeout '= /v1/admin/billing/price-sync/runs' 140s
assert_read_timeout '^/v1/public/conversation-share/files/[1-9][0-9]?$' 130s
printf '%s\n' 'PASS rendered model, catalog sync, speech, uploads, SSE and downloads use their route timeouts'
