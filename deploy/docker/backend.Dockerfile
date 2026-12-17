FROM golang:1.26.12-bookworm AS build
WORKDIR /src
COPY backend-go/go.mod backend-go/go.sum ./
RUN go mod download
COPY backend-go/cmd ./cmd
COPY backend-go/internal ./internal
COPY backend-go/migrations ./migrations
RUN CGO_ENABLED=0 go build -trimpath -o /out/ ./cmd/...

FROM debian:bookworm-slim AS export-fonts
RUN apt-get update \
    && apt-get install -y --no-install-recommends fonts-noto-cjk python3-fonttools
COPY deploy/docker/document-renderer/extract-fonts.py /opt/extract-fonts.py
RUN mkdir /export-fonts \
    && python3 /opt/extract-fonts.py \
    && cp /usr/share/doc/fonts-noto-cjk/copyright /export-fonts/LICENSE

FROM debian:bookworm-slim AS document-renderer
RUN apt-get update \
    && apt-get install -y --no-install-recommends pandoc libreoffice-writer \
    && rm -r /var/lib/apt/lists/* \
    && groupadd --gid 10001 agent \
    && useradd --uid 10001 --gid 10001 --no-create-home agent \
    && install -d -m 0700 -o agent -g agent /run/document-renderer
COPY --from=export-fonts /export-fonts /usr/local/share/fonts/noto-cjk-sc
RUN fc-cache -f
COPY --from=build /out/document-renderer /usr/local/bin/document-renderer
COPY deploy/docker/document-renderer/reference.docx /opt/document-renderer/reference.docx
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/document-renderer"]

FROM debian:bookworm-slim AS backend
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl poppler-utils poppler-data libreoffice-impress fonts-noto-cjk \
    && rm -r /var/lib/apt/lists/* \
    && groupadd --gid 10001 agent \
    && useradd --uid 10001 --gid 10001 --no-create-home agent \
    && install -d -m 0700 -o agent -g agent /run/document-renderer
COPY --from=build /out/ /usr/local/bin/
COPY backend-go/internal/prompts/*.txt /opt/prompts/
USER 10001:10001
EXPOSE 3000
CMD ["/usr/local/bin/api"]
