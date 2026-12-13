from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from .inspector import inspect_file
from .spec import MappingSpec
from .transformer import run_transform
from .verifier import verify_and_audit, verify_total_locations
from .writer import write_output_workbook


def _run_action_in_process(payload_path: Path) -> dict[str, Any]:
    payload = json.loads(payload_path.read_text(encoding="utf-8"))
    deadline = payload["deadline"]
    if time.monotonic() >= deadline:
        raise TimeoutError("table job deadline elapsed")
    action = payload["action"]
    work_dir = Path(payload["workDir"])
    files: dict[str, dict[str, str]] = payload["files"]

    if action == "inspect":
        inspected = []
        for file_id, meta in files.items():
            inspected.append(inspect_file(file_id, meta["name"], Path(meta["path"]), meta["kind"]))
        return {"status": "OK", "files": inspected}

    spec = MappingSpec.model_validate(payload["spec"])
    file_paths = {fid: Path(meta["path"]) for fid, meta in files.items()}
    for source in spec.sources:
        if source.file_id not in files or source.kind != files[source.file_id]["kind"]:
            raise ValueError(f"source file type or ID does not match attachment: {source.alias}")

    if action == "dry_run":
        result = run_transform(spec, file_paths)
        l1_pass = len(result.schema_errors) == 0
        l3_pass = all(c.get("status") == "PASS" for c in result.preflight_checks)
        if l1_pass and l3_pass:
            if files[spec.target.template_file_id]["kind"] != "xlsx":
                raise ValueError("target template must be an XLSX file")
            raw_path = work_dir / "dry_run.xlsx"
            layout = write_output_workbook(file_paths[spec.target.template_file_id], raw_path, result)
            verify_total_locations(spec, raw_path, layout)
        return {
            "status": "PASS" if (l1_pass and l3_pass) else "FAIL",
            "preview": result.preview,
            "warnings": result.warnings,
            "schemaErrors": result.schema_errors[:30],
            "preflightChecks": result.preflight_checks,
            "sourceLedgers": {
                alias: {
                    "fileId": l.file_id,
                    "sheet": l.sheet,
                    "rawRows": l.raw_rows,
                    "validRows": l.valid_rows,
                    "excludedBlankRows": l.excluded_blank_rows,
                    "excludedHiddenRows": l.excluded_hidden_rows,
                    "excludedSummaryRows": l.excluded_summary_rows,
                }
                for alias, l in result.ledgers.items()
            },
        }

    if action == "execute":
        template_id = spec.target.template_file_id
        if template_id not in files or files[template_id]["kind"] != "xlsx":
            raise ValueError("target template must be an XLSX file")
        result = run_transform(spec, file_paths)
        if result.schema_errors:
            return {
                "status": "FAIL",
                "auditReport": {
                    "status": "FAIL",
                    "gates": {
                        "L1_schema": {
                            "status": "FAIL",
                            "errorCount": len(result.schema_errors),
                            "errors": result.schema_errors[:30],
                        }
                    },
                    "warnings": result.warnings,
                },
            }
        written_path = work_dir / "output_raw.xlsx"
        write_meta = write_output_workbook(file_paths[template_id], written_path, result)
        final_path, audit_report = verify_and_audit(
            spec=spec,
            written_path=written_path,
            work_dir=work_dir,
            transform=result,
            write_meta=write_meta,
            deadline=deadline,
        )
        return {
            "status": audit_report["status"],
            "auditReport": audit_report,
            "outputPath": str(final_path) if audit_report["status"] == "PASS" else "",
        }

    raise ValueError(f"unknown action: {action}")


def run_isolated_job(
    payload: dict[str, Any], work_dir: Path, deadline: float, cancelled: threading.Event,
) -> dict[str, Any]:
    """Run each table job in a dedicated subprocess group so OS reclaims memory and kills orphan soffice."""
    if cancelled.is_set() or time.monotonic() >= deadline:
        raise TimeoutError("table job cancelled or timed out")
    payload["deadline"] = deadline
    payload["workDir"] = str(work_dir)
    payload_path = work_dir / "job_request.json"
    result_path = work_dir / "job_result.json"
    payload_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    cmd = [sys.executable, "-m", "app.job_runner", str(payload_path), str(result_path)]
    proc = subprocess.Popen(
        cmd,
        cwd=str(Path(__file__).resolve().parent.parent),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        while not cancelled.is_set() and time.monotonic() < deadline:
            try:
                _, stderr = proc.communicate(timeout=min(0.2, max(0, deadline - time.monotonic())))
                break
            except subprocess.TimeoutExpired:
                continue
        else:
            raise TimeoutError("table job cancelled or timed out")
    except BaseException:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.communicate()
        raise

    if time.monotonic() >= deadline:
        raise TimeoutError("table job timed out")
    if result_path.exists():
        return json.loads(result_path.read_text(encoding="utf-8"))
    err = stderr.decode("utf-8", errors="replace").strip()[:600]
    raise RuntimeError(f"table job crashed (code {proc.returncode}): {err}")


if __name__ == "__main__":
    req_path = Path(sys.argv[1])
    res_path = Path(sys.argv[2])
    try:
        output = _run_action_in_process(req_path)
    except TimeoutError as exc:
        output = {"status": "TIMEOUT", "error": str(exc)}
    except Exception as exc:
        output = {"status": "ERROR", "error": f"{type(exc).__name__}: {exc}"}
    res_path.write_text(json.dumps(output, ensure_ascii=False), encoding="utf-8")
