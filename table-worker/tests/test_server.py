from __future__ import annotations

import asyncio
import email
import json
import time
from pathlib import Path

import openpyxl
import pytest
from fastapi.testclient import TestClient

from app import server


def _create_sample_files(tmp_path: Path) -> tuple[Path, Path]:
    src = tmp_path / "src.csv"
    src.write_text("订单号,金额\n001,100.50\n002,200.25\n合计,300.75\n", encoding="utf-8")

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "结果"
    ws.append(["订单编号", "金额", "含税"])
    ws.append(["", 0, "=B2*1.06"])
    ws.append(["总计", "=SUM(B2:B2)", "=SUM(C2:C2)"])
    tpl = tmp_path / "tpl.xlsx"
    wb.save(tpl)
    return src, tpl


def test_http_inspect_dry_run_and_execute(tmp_path: Path):
    if server.find_soffice() is None:
        pytest.skip("soffice required")
    client = TestClient(server.app)

    health = client.get("/healthz")
    assert health.status_code == 200
    assert health.json()["status"] == "ok"

    src, tpl = _create_sample_files(tmp_path)
    manifest = [
        {"fileId": "f-src", "name": "src.csv", "kind": "csv"},
        {"fileId": "f-tpl", "name": "tpl.xlsx", "kind": "xlsx"},
    ]

    # 1. Inspect
    res = client.post(
        "/v1/inspect",
        data={"manifest": json.dumps(manifest)},
        files=[
            ("files", ("src.csv", src.read_bytes(), "text/csv")),
            ("files", ("tpl.xlsx", tpl.read_bytes(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")),
        ],
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert len(body["files"]) == 2
    assert body["files"][0]["sheets"][0]["candidateSummaryRows"] == [4]

    spec = {
        "spec_version": "1.0",
        "sources": [{"alias": "s", "file_id": "f-src", "kind": "csv", "string_columns": ["订单号"]}],
        "pipeline": [{"op": "clean_number", "source": "s", "params": {"column": "金额"}}],
        "target": {
            "template_file_id": "f-tpl",
            "regions": [{
                "sheet": "结果",
                "write_mode": "expand_rows",
                "source_table": "s",
                "start_row": 2,
                "template_style_row": 2,
                "preserve_formula_columns": ["C"],
                "column_mappings": [
                    {"target_col": "A", "from_col": "订单号", "required": True, "target_type": "string"},
                    {"target_col": "B", "from_col": "金额", "required": True, "target_type": "decimal", "scale": 2},
                ],
            }],
        },
        "checks": {
            "sum_reconciliations": [{
                "source": "s",
                "source_col": "金额",
                "target_sheet": "结果",
                "target_col": "B",
                "tolerance": "0.00",
            }],
        },
    }

    # 2. Dry-run
    dry = client.post(
        "/v1/dry-run",
        data={"manifest": json.dumps(manifest), "spec": json.dumps(spec)},
        files=[
            ("files", ("src.csv", src.read_bytes(), "text/csv")),
            ("files", ("tpl.xlsx", tpl.read_bytes(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")),
        ],
    )
    assert dry.status_code == 200, dry.text
    dry_json = dry.json()
    assert dry_json["status"] == "PASS"
    assert dry_json["preview"]["totalOutputRows"] == 2
    assert dry_json["preflightChecks"][0]["sourceMatchesOriginalSummary"] is True

    bad_spec = json.loads(json.dumps(spec))
    bad_spec["target"]["regions"][0]["sheet"] = "Missing sheet"
    bad_spec["checks"]["sum_reconciliations"][0]["target_sheet"] = "Missing sheet"
    invalid = client.post(
        "/v1/dry-run",
        data={"manifest": json.dumps(manifest), "spec": json.dumps(bad_spec)},
        files=[("files", ("src.csv", src.read_bytes())), ("files", ("tpl.xlsx", tpl.read_bytes()))],
    )
    assert invalid.status_code == 422
    assert "target template sheet not found" in invalid.json()["detail"]

    # 3. Execute -> multipart/mixed response with report + workbook
    exe = client.post(
        "/v1/execute",
        data={"manifest": json.dumps(manifest), "spec": json.dumps(spec)},
        files=[
            ("files", ("src.csv", src.read_bytes(), "text/csv")),
            ("files", ("tpl.xlsx", tpl.read_bytes(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")),
        ],
    )
    assert exe.status_code == 200, exe.text
    raw_msg = (f"Content-Type: {exe.headers['content-type']}\r\nMIME-Version: 1.0\r\n\r\n").encode() + exe.content
    parsed = email.message_from_bytes(raw_msg)
    parts = {p.get_param("name", header="content-disposition"): p.get_payload(decode=True) for p in parsed.get_payload()}
    report = json.loads(parts["report"].decode("utf-8"))
    assert report["status"] == "PASS"
    assert parts["workbook"].startswith(b"PK\x03\x04")


def test_http_inherited_deadline_before_starting_job(monkeypatch):
    def unexpected_job(*args, **kwargs):
        pytest.fail("deadline must be checked before launching work")

    monkeypatch.setattr(server, "run_isolated_job", unexpected_job)
    client = TestClient(server.app)
    for endpoint in ("inspect", "dry-run", "execute"):
        expired = str(time.time_ns() // 1_000_000 - 100)
        response = client.post(f"/v1/{endpoint}", headers={"X-Internal-Deadline-Ms": expired})
        assert response.status_code == 504
    response = client.post("/v1/inspect", headers={"X-Internal-Deadline-Ms": "invalid"})
    assert response.status_code == 400

@pytest.mark.parametrize(("stage", "source", "code"), [
    ("claim", "control_deadline", "TABLE_WORKER_QUEUE_TIMEOUT"),
    ("upload", "file_io_deadline", "FILE_IO_TIMEOUT"),
    ("execute", "job_deadline", "TABLE_WORKER_TIMEOUT"),
])
def test_http_timeout_logs_the_effective_stage(monkeypatch, caplog, stage, source, code):
    async def stalled_upload(*args, **kwargs):
        await asyncio.Future()

    async def expired_job(*args, **kwargs):
        assert stage == "execute"
        raise TimeoutError("table job deadline elapsed")

    monkeypatch.setattr(server, "_gate", asyncio.Semaphore(0 if stage == "claim" else 1))
    monkeypatch.setattr(server, "_run_job", expired_job)
    if stage == "claim":
        monkeypatch.setitem(server.TIMEOUTS, "SERVICE_CONTROL_TIMEOUT_SECONDS", 0.02)
    if stage == "upload":
        monkeypatch.setitem(server.TIMEOUTS, "FILE_IO_TIMEOUT_SECONDS", 0.02)
        monkeypatch.setattr(server, "_save_uploads", stalled_upload)

    client = TestClient(server.app)
    response = client.post(
        "/v1/inspect", headers={"X-Request-Id": "timeout-fixture"},
        data={"manifest": json.dumps([{"fileId": "src"}])},
        files={"files": ("src.csv", b"id,amount\n1,2\n")},
    )
    assert response.status_code == 504
    assert response.json()["code"] == code
    assert f"request_id='timeout-fixture' action=inspect stage={stage} deadline_ms=" in caplog.text
    assert f"source={source} code={code}" in caplog.text
