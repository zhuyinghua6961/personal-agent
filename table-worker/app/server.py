from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Iterator

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.datastructures import UploadFile

from .job_runner import run_isolated_job
from .timeouts import DEADLINE_HEADER, TIMEOUTS, job_deadline
from .verifier import find_soffice

MAX_FILE_BYTES = int(os.environ.get("TABLE_WORKER_MAX_FILE_BYTES", str(50 * 1024 * 1024)))
MAX_FILES = 24
MAX_REQUEST_BYTES = MAX_FILES * MAX_FILE_BYTES + 2 * 1024 * 1024
MAX_WORKERS = max(1, min(4, int(os.environ.get("TABLE_WORKER_CONCURRENCY", "2"))))
logger = logging.getLogger("uvicorn.error")

app = FastAPI(title="personal-agent-table-worker", docs_url=None, redoc_url=None, openapi_url=None)
_gate = asyncio.Semaphore(MAX_WORKERS)


async def _save_uploads(work_dir: Path, uploads: list[UploadFile], manifest: Any) -> dict[str, dict[str, str]]:
    if not isinstance(manifest, list) or not 1 <= len(manifest) <= MAX_FILES or len(uploads) != len(manifest):
        raise HTTPException(status_code=400, detail="files count must match manifest entries")
    saved: dict[str, dict[str, str]] = {}
    for upload, meta in zip(uploads, manifest, strict=True):
        if not isinstance(meta, dict):
            raise HTTPException(status_code=400, detail="invalid manifest entry")
        file_id = str(meta.get("fileId", "")).strip()
        name = str(meta.get("name") or upload.filename or "file.xlsx").strip()
        if not file_id or len(file_id) > 128 or file_id in saved:
            raise HTTPException(status_code=400, detail="invalid or duplicate fileId in manifest")
        kind = str(meta.get("kind") or Path(name).suffix[1:]).lower()
        if kind not in ("xlsx", "xls", "csv"):
            raise HTTPException(status_code=422, detail=f"unsupported file kind: {kind}")
        if not upload.size or upload.size > MAX_FILE_BYTES:
            raise HTTPException(status_code=413, detail=f"invalid size for file {name}")
        dest = work_dir / f"{uuid.uuid4().hex}.{kind}"
        with dest.open("wb") as out:
            while chunk := await upload.read(256 * 1024):
                out.write(chunk)
        await upload.close()
        saved[file_id] = {"name": name, "path": str(dest), "kind": kind}
    return saved


def _parse_json_field(raw: Any, label: str) -> Any:
    if not isinstance(raw, str):
        raise HTTPException(status_code=400, detail=f"missing {label}")
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail=f"invalid {label} JSON: {exc.msg}") from exc


def _cleanup(work_dir: Path) -> None:
    shutil.rmtree(work_dir, ignore_errors=True)


class JobResponse(StreamingResponse):
    def __init__(self, parts: Iterator[bytes], media_type: str, work_dir: Path, deadline: float):
        super().__init__(parts, media_type=media_type)
        self.parts = parts
        self.work_dir = work_dir
        self.deadline = deadline

    async def __call__(self, scope, receive, send):
        try:
            async with asyncio.timeout(max(0, self.deadline - time.monotonic())):
                await super().__call__(scope, receive, send)
        finally:
            self.parts.close()
            _cleanup(self.work_dir)


def _build_multipart_response(report: dict[str, Any], output_path: Path | None, work_dir: Path, deadline: float) -> StreamingResponse:
    boundary = f"tw-{uuid.uuid4().hex}"
    if output_path is not None and output_path.stat().st_size > MAX_FILE_BYTES:
        raise HTTPException(status_code=413, detail="generated workbook exceeds size limit")

    def parts() -> Iterator[bytes]:
        yield (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="report"\r\n'
            "Content-Type: application/json; charset=utf-8\r\n\r\n"
        ).encode()
        yield json.dumps(report, ensure_ascii=False).encode()
        yield b"\r\n"
        if output_path is not None:
            yield (
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="workbook"; filename="output.xlsx"\r\n'
                "Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n"
            ).encode()
            with output_path.open("rb") as workbook:
                while chunk := workbook.read(256 * 1024):
                    yield chunk
            yield b"\r\n"
        yield f"--{boundary}--\r\n".encode()

    return JobResponse(parts(), f"multipart/mixed; boundary={boundary}", work_dir, deadline)


async def _run_job(request: Request, payload: dict[str, Any], work_dir: Path, deadline: float) -> dict[str, Any]:
    cancelled = threading.Event()
    job = asyncio.create_task(asyncio.to_thread(run_isolated_job, payload, work_dir, deadline, cancelled))
    try:
        while not job.done():
            if await request.is_disconnected():
                raise HTTPException(status_code=499, detail="table request disconnected")
            await asyncio.wait((job,), timeout=0.2)
        return job.result()
    finally:
        if not job.done():
            cancelled.set()
            await asyncio.gather(asyncio.shield(job), return_exceptions=True)


async def _process(request: Request, action: str) -> Response:
    started = time.monotonic()
    started_ms = time.time_ns() // 1_000_000
    inherited_deadline = request.headers.get(DEADLINE_HEADER)
    try:
        deadline = job_deadline(inherited_deadline)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    request_id = request.headers.get("X-Request-Id", "")
    received = 0

    async def receive() -> dict[str, Any]:
        nonlocal received
        event = await request.receive()
        received += len(event.get("body", b""))
        if received > MAX_REQUEST_BYTES:
            raise HTTPException(status_code=413, detail="table request exceeds attachment quota")
        return event

    bounded = Request(request.scope, receive=receive)
    stage, source, code = "request", "job_deadline", "TABLE_WORKER_TIMEOUT"
    effective_deadline = deadline
    try:
        if deadline <= time.monotonic():
            raise TimeoutError("table job deadline elapsed")
        stage = "claim"
        claim_deadline = time.monotonic() + TIMEOUTS["SERVICE_CONTROL_TIMEOUT_SECONDS"]
        if claim_deadline < deadline:
            effective_deadline = claim_deadline
            source, code = "control_deadline", "TABLE_WORKER_QUEUE_TIMEOUT"
        async with asyncio.timeout(max(0, effective_deadline - time.monotonic())):
            await _gate.acquire()
        try:
            work_dir = Path(tempfile.mkdtemp(prefix=f"tw-{action}-"))
            streaming = False
            try:
                stage, source, code = "upload", "job_deadline", "TABLE_WORKER_TIMEOUT"
                upload_deadline = time.monotonic() + TIMEOUTS["FILE_IO_TIMEOUT_SECONDS"]
                effective_deadline = min(deadline, upload_deadline)
                if upload_deadline < deadline:
                    source, code = "file_io_deadline", "FILE_IO_TIMEOUT"
                async with asyncio.timeout(max(0, effective_deadline - time.monotonic())):
                    async with bounded.form(max_files=MAX_FILES, max_fields=2) as form:
                        files = form.getlist("files")
                        if any(not isinstance(upload, UploadFile) for upload in files):
                            raise HTTPException(status_code=400, detail="invalid file part")
                        manifest = _parse_json_field(form.get("manifest"), "manifest")
                        spec = _parse_json_field(form.get("spec"), "spec") if action != "inspect" else None
                        saved = await _save_uploads(work_dir, files, manifest)
                stage, source, code = "execute", "job_deadline", "TABLE_WORKER_TIMEOUT"
                effective_deadline = deadline
                result = await _run_job(request, {"action": action, "files": saved, "spec": spec}, work_dir, deadline)
                if result.get("status") == "TIMEOUT":
                    raise TimeoutError(result.get("error", "table job timed out"))
                if result.get("status") == "ERROR":
                    raise HTTPException(status_code=422, detail=result.get("error", "table job failed"))
                if action != "execute":
                    return JSONResponse(result)
                output = Path(result["outputPath"]) if result.get("outputPath") else None
                response_end = min(deadline + TIMEOUTS["SERVICE_TIMEOUT_GRACE_SECONDS"],
                                   time.monotonic() + TIMEOUTS["FILE_IO_TIMEOUT_SECONDS"])
                response = _build_multipart_response(result["auditReport"], output, work_dir, response_end)
                streaming = True
                return response
            finally:
                if not streaming:
                    _cleanup(work_dir)
        finally:
            _gate.release()
    except TimeoutError as exc:
        logger.warning("table job request_id=%r action=%s stage=%s deadline_ms=%d elapsed_ms=%d source=%s code=%s",
                       request_id, action, stage, started_ms + (effective_deadline - started) * 1000,
                       (time.monotonic() - started) * 1000, source, code)
        return JSONResponse({"detail": str(exc) or "table request timed out", "code": code}, status_code=504)


@app.get("/healthz")
async def healthz() -> dict[str, Any]:
    return {"status": "ok", "concurrency": MAX_WORKERS, "libreoffice": find_soffice() is not None}


@app.post("/v1/inspect")
async def inspect_endpoint(request: Request) -> Response:
    return await _process(request, "inspect")


@app.post("/v1/dry-run")
async def dry_run_endpoint(request: Request) -> Response:
    return await _process(request, "dry_run")


@app.post("/v1/execute")
async def execute_endpoint(request: Request) -> Response:
    return await _process(request, "execute")
