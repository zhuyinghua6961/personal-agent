FROM golang:1.24-alpine AS build
ENV CGO_ENABLED=0 GOBIN=/out
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go install -trimpath github.com/minio/minio@v0.0.0-20251015172955-9e49d5e7a648 \
    && go install -trimpath github.com/minio/mc@v0.0.0-20250813083541-7394ce0dd2a8

FROM alpine:3.22
RUN apk add --no-cache ca-certificates \
    && addgroup -S -g 10001 storage && adduser -S -D -u 10001 -G storage storage \
    && mkdir /data && chown storage:storage /data
COPY --from=build /out/ /usr/local/bin/
COPY --chmod=755 minio-init.sh /usr/local/bin/init-minio
USER storage
