FROM golang:1.24-bookworm AS build
WORKDIR /src
COPY backend-go/go.mod backend-go/go.sum ./
RUN go mod download
COPY backend-go/cmd ./cmd
COPY backend-go/internal ./internal
COPY backend-go/migrations ./migrations
RUN CGO_ENABLED=0 go build -trimpath -o /out/ ./cmd/...

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl poppler-utils poppler-data libreoffice-impress fonts-noto-cjk \
    && rm -r /var/lib/apt/lists/* \
    && groupadd --gid 10001 agent \
    && useradd --uid 10001 --gid 10001 --no-create-home agent
COPY --from=build /out/ /usr/local/bin/
COPY backend-go/internal/prompts/*.txt /opt/prompts/
USER 10001:10001
EXPOSE 3000
CMD ["/usr/local/bin/api"]
