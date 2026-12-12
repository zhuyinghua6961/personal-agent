FROM debian:bookworm-slim AS export-fonts
RUN apt-get update \
    && apt-get install -y --no-install-recommends fonts-noto-cjk python3-fonttools \
    && rm -rf /var/lib/apt/lists/*
COPY deploy/docker/document-renderer/extract-fonts.py /opt/extract-fonts.py
RUN mkdir /export-fonts \
    && python3 /opt/extract-fonts.py \
    && cp /usr/share/doc/fonts-noto-cjk/copyright /export-fonts/LICENSE

FROM debian:bookworm-slim AS table-worker
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 \
        python3-venv \
        libreoffice-calc \
        libreoffice-core \
        fontconfig \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 agent \
    && useradd --uid 10001 --gid 10001 --no-create-home agent \
    && install -d -m 0700 -o agent -g agent /run/table-worker /var/lib/table-worker
COPY --from=export-fonts /export-fonts /usr/local/share/fonts/noto-cjk-sc
RUN fc-cache -f
WORKDIR /opt/table-worker
COPY table-worker/requirements.txt /opt/table-worker/requirements.txt
RUN python3 -m venv /opt/table-worker/.venv \
    && /opt/table-worker/.venv/bin/pip install --no-cache-dir -r /opt/table-worker/requirements.txt
COPY table-worker/app /opt/table-worker/app
COPY table-worker/pytest.ini /opt/table-worker/pytest.ini
COPY table-worker/tests /opt/table-worker/tests
ENV TABLE_WORKER_SOCKET=/run/table-worker/worker.sock \
    TABLE_WORKER_CONCURRENCY=2 \
    TABLE_WORKER_TIMEOUT_SECONDS=240 \
    TABLE_WORKER_MAX_FILE_BYTES=52428800 \
    TMPDIR=/var/lib/table-worker \
    PYTHONUNBUFFERED=1
USER 10001:10001
ENTRYPOINT ["/bin/sh", "-c", "rm -f \"$TABLE_WORKER_SOCKET\" && exec /opt/table-worker/.venv/bin/uvicorn app.server:app --uds \"$TABLE_WORKER_SOCKET\" --workers 1 --log-level info"]
