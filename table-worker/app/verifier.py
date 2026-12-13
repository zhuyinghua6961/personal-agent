from __future__ import annotations

import datetime as dt
import os
import shutil
import subprocess
import time
from copy import deepcopy
from decimal import Decimal
from pathlib import Path
from typing import Any
from zipfile import ZipFile

import openpyxl
from lxml import etree
from openpyxl.utils import column_index_from_string, coordinate_to_tuple, get_column_letter

from .spec import MappingSpec
from .timeouts import TIMEOUTS
from .transformer import TransformResult, parse_decimal_value
from .writer import shifted_row


def find_soffice() -> str | None:
    for name in ("soffice", "libreoffice"):
        found = shutil.which(name)
        if found:
            return found
    return None


def recalculate_with_libreoffice(
    input_xlsx: Path,
    work_dir: Path,
    deadline: float,
) -> Path:
    soffice = find_soffice()
    if not soffice:
        raise RuntimeError("LIBREOFFICE_UNAVAILABLE: soffice binary not found")

    profile_dir = work_dir / "lo_profile"
    recalc_dir = work_dir / "lo_recalc"
    profile_dir.mkdir(parents=True, exist_ok=True)
    recalc_dir.mkdir(parents=True, exist_ok=True)

    cmd = [
        soffice,
        f"-env:UserInstallation=file://{profile_dir.resolve()}",
        "--headless",
        "--nolockcheck",
        "--nodefault",
        "--norestore",
        "--convert-to",
        "xlsx",
        "--outdir",
        str(recalc_dir.resolve()),
        str(input_xlsx.resolve()),
    ]
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": str(work_dir.resolve()),
        "XDG_CACHE_HOME": str((work_dir / "xdg_cache").resolve()),
        "LANG": "C.UTF-8",
    }

    if time.monotonic() >= deadline:
        raise TimeoutError("table job deadline elapsed before LibreOffice recalculation")

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    try:
        stdout, stderr = proc.communicate(timeout=max(0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired as exc:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        proc.wait()
        raise TimeoutError("table job deadline elapsed during LibreOffice recalculation") from exc

    if proc.returncode != 0:
        err_msg = stderr.decode("utf-8", errors="replace").strip()[:400]
        raise RuntimeError(f"LibreOffice recalculation failed ({proc.returncode}): {err_msg}")

    recalculated = recalc_dir / input_xlsx.name
    if not recalculated.exists() or recalculated.stat().st_size == 0:
        raise RuntimeError("LibreOffice exited cleanly but produced empty output")
    return recalculated


SPREADSHEET_NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def cache_formula_results(written: Path, recalculated: Path, delivered: Path) -> dict[str, Any]:
    """Copy Calc formula caches into the original workbook XML, preserving cells, formulas and styles."""
    source = openpyxl.load_workbook(written, read_only=True)
    calc = openpyxl.load_workbook(recalculated, read_only=True)
    formula_count = 0
    errors: list[dict[str, Any]] = []
    uncached: list[dict[str, Any]] = []
    ns = SPREADSHEET_NS
    try:
        if source.sheetnames != calc.sheetnames:
            raise ValueError("Calc changed the workbook sheet list")
        sheet_paths = {
            sheet._worksheet_path: (sheet.title, calc[sheet.title]._worksheet_path, calc[sheet.title]._shared_strings)
            for sheet in source.worksheets
        }
        parser = etree.XMLParser(resolve_entities=False, no_network=True)
        with ZipFile(written) as original, ZipFile(recalculated) as computed, ZipFile(delivered, "w") as output:
            for entry in original.infolist():
                data = original.read(entry)
                if entry.filename in sheet_paths:
                    title, calc_path, shared_strings = sheet_paths[entry.filename]
                    root = etree.fromstring(data, parser)
                    formulas = [cell for cell in root.iter(ns + "c") if cell.find(ns + "f") is not None]
                    if formulas:
                        calc_root = etree.fromstring(computed.read(calc_path), parser)
                        caches = {
                            cell.get("r"): cell for cell in calc_root.iter(ns + "c") if cell.find(ns + "f") is not None
                        }
                        for cell in formulas:
                            formula_count += 1
                            coord = cell.get("r")
                            calc_cell = caches.get(coord)
                            cached = calc_cell.find(ns + "v") if calc_cell is not None else None
                            if cached is None or (cached.text is None and calc_cell.get("t", "n") != "str"):
                                uncached.append({"sheet": title, "cell": coord})
                                continue
                            cache_type = calc_cell.get("t", "n")
                            cached = deepcopy(cached)
                            if cache_type == "s":
                                cached.text = shared_strings[int(cached.text)]
                                cache_type = "str"
                            if cache_type not in ("n", "b", "str", "e"):
                                uncached.append({"sheet": title, "cell": coord})
                                continue
                            if cache_type == "e":
                                errors.append({"sheet": title, "cell": coord, "error": cached.text})
                            previous = cell.find(ns + "v")
                            if previous is not None:
                                cell.remove(previous)
                            cell.set("t", cache_type)
                            cell.append(cached)
                        data = etree.tostring(root)
                output.writestr(entry, data)
    finally:
        source.close()
        calc.close()

    return {
        "status": "FAIL" if errors or uncached else "PASS",
        "engine": "libreoffice-calc",
        "formulaCount": formula_count,
        "newErrorCount": len(errors),
        "newErrors": errors[:30],
        "uncachedFormulaCount": len(uncached),
        "uncachedFormulas": uncached[:10],
    }


def _same_value(expected: Any, actual: Any) -> bool:
    if isinstance(expected, dt.date):
        return (actual.date() if isinstance(actual, dt.datetime) else actual) == expected
    if isinstance(expected, bool):
        return isinstance(actual, bool) and expected == actual
    if isinstance(expected, (Decimal, int)):
        return isinstance(actual, (float, int)) and not isinstance(actual, bool) and parse_decimal_value(actual) == expected
    if expected == "":
        return actual is None or actual == ""
    return expected == actual


def verify_written_values(workbook: Any, transform: TransformResult, write_meta: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[tuple[str, str], Decimal]]:
    reports = []
    sums: dict[tuple[str, str], Decimal] = {}
    insertions = write_meta["insertions"]
    for ro, written in zip(transform.region_outputs, write_meta["regions"], strict=True):
        region = ro["region"]
        ws = workbook[region.sheet]
        failures = []
        error_count = 0
        rows_read = 0
        if region.write_mode == "cell_map":
            cells = []
            for coord, expected in ro["cell_values"].items():
                row, col = coordinate_to_tuple(coord)
                row = shifted_row(region.sheet, row, insertions)
                cells.append((f"{get_column_letter(col)}{row}", expected, ws.cell(row, col).value))
            for cell, expected, actual in cells:
                if not _same_value(expected, actual):
                    error_count += 1
                    if len(failures) < 20:
                        failures.append(cell)
        else:
            mappings = [(m, column_index_from_string(m.target_col)) for m in region.column_mappings]
            first = min(col for _, col in mappings)
            last = max(col for _, col in mappings)
            rows = ws.iter_rows(
                min_row=written["startRow"], max_row=written["endRow"],
                min_col=first, max_col=last, values_only=True,
            )
            expected_rows = iter(ro["dataframe"].itertuples(index=False, name=None))
            for index, row in enumerate(rows, start=written["startRow"]):
                expected_values = next(expected_rows, None)
                if expected_values is not None:
                    rows_read += 1
                for map_index, (mapping, col) in enumerate(mappings):
                    expected = expected_values[map_index] if expected_values is not None else None
                    actual = row[col - first]
                    if not _same_value(expected, actual):
                        error_count += 1
                        if len(failures) < 20:
                            failures.append(f"{mapping.target_col}{index}")
                    elif actual is not None and mapping.target_type in ("decimal", "integer"):
                        key = (region.sheet, mapping.target_col)
                        sums[key] = sums.get(key, Decimal("0")) + parse_decimal_value(actual)
            if rows_read != ro["row_count"]:
                error_count += 1
        reports.append({
            **written, "rowsRead": rows_read, "mismatchCount": error_count, "mismatchCells": failures,
            "status": "FAIL" if error_count else "PASS",
        })
    return reports, sums


def verify_total_locations(spec: MappingSpec, workbook_path: Path, write_meta: dict[str, Any]) -> None:
    totals = [rule for rule in spec.checks.sum_reconciliations if rule.target_total_cell]
    if not totals:
        return
    workbook = openpyxl.load_workbook(workbook_path, read_only=True)
    try:
        for rule in totals:
            row, col = coordinate_to_tuple(rule.target_total_cell)
            row = shifted_row(rule.target_sheet, row, write_meta["insertions"])
            cell = workbook[rule.target_sheet].cell(row, col)
            if cell.data_type != "f" and (not isinstance(cell.value, (int, float)) or isinstance(cell.value, bool)):
                raise ValueError(f"expected numeric total or formula at {rule.target_sheet}!{get_column_letter(col)}{row}")
    finally:
        workbook.close()


def verify_and_audit(
    spec: MappingSpec,
    written_path: Path,
    work_dir: Path,
    transform: TransformResult,
    write_meta: dict[str, Any],
    deadline: float | None = None,
) -> tuple[Path, dict[str, Any]]:
    if deadline is None:
        deadline = time.monotonic() + TIMEOUTS["TABLE_WORKER_JOB_TIMEOUT_SECONDS"]
    final_path = work_dir / "verified.xlsx"
    l2_report: dict[str, Any] = {"status": "FAIL", "engine": "unavailable", "error": "LIBREOFFICE_UNAVAILABLE"}
    if find_soffice() is not None:
        recalculated = recalculate_with_libreoffice(written_path, work_dir, deadline)
        l2_report = cache_formula_results(written_path, recalculated, final_path)

    reconciliations = [dict(c) for c in transform.preflight_checks if c["kind"] != "rows"]
    row_checks = [dict(c) for c in transform.preflight_checks if c["kind"] == "rows"]
    regions = []
    if l2_report["status"] == "PASS":
        wb = openpyxl.load_workbook(final_path, data_only=True, read_only=True)
        try:
            regions, sums = verify_written_values(wb, transform, write_meta)
            for rule, entry in zip(spec.checks.sum_reconciliations, reconciliations):
                if entry["status"] != "PASS":
                    continue
                expected = Decimal(entry["expectedTargetSum"])
                tolerance = Decimal(rule.tolerance)
                written_sum = sums.get((rule.target_sheet, rule.target_col), Decimal("0"))
                entry["plannedTargetSum"] = entry["targetSum"]
                entry["targetSum"] = format(written_sum, "f")
                entry["delta"] = format(abs(written_sum - expected), "f")
                if abs(written_sum - expected) > tolerance:
                    entry.update(status="FAIL", reason="written amount does not match source amount")
                if rule.target_total_cell:
                    row, col = coordinate_to_tuple(rule.target_total_cell)
                    row = shifted_row(rule.target_sheet, row, write_meta["insertions"])
                    cell = wb[rule.target_sheet].cell(row, col)
                    value = cell.value
                    entry["targetTotalCell"] = f"{rule.target_sheet}!{get_column_letter(col)}{row}"
                    if not isinstance(value, (int, float)) or isinstance(value, bool):
                        entry.update(status="FAIL", reason="recalculated total cell is missing or non-numeric")
                        continue
                    actual = parse_decimal_value(value)
                    entry["recalculatedTotalValue"] = format(actual, "f")
                    if abs(actual - expected) > tolerance:
                        entry.update(status="FAIL", reason="recalculated total differs from expected amount")
        finally:
            wb.close()

    l1_pass = not transform.schema_errors
    l2_pass = l2_report["status"] == "PASS"
    l3_pass = l2_pass and all(c["status"] == "PASS" for c in reconciliations)
    l4_pass = l2_pass and all(c["status"] == "PASS" for c in row_checks + regions)
    return final_path, {
        "status": "PASS" if l1_pass and l2_pass and l3_pass and l4_pass else "FAIL",
        "gates": {
            "L1_schema": {
                "status": "PASS" if l1_pass else "FAIL",
                "errorCount": len(transform.schema_errors),
                "errors": transform.schema_errors[:30],
            },
            "L2_formulas": l2_report,
            "L3_reconciliation": {"status": "PASS" if l3_pass else "FAIL", "checks": reconciliations},
            "L4_written_values": {"status": "PASS" if l4_pass else "FAIL", "checks": row_checks, "regions": regions},
        },
        "sourceLedgers": {
            alias: {
                "fileId": l.file_id, "sheet": l.sheet, "rawRows": l.raw_rows, "validRows": l.valid_rows,
                "excludedBlankRows": l.excluded_blank_rows, "excludedHiddenRows": l.excluded_hidden_rows,
                "excludedSummaryRows": l.excluded_summary_rows, "summaryBaselineSums": l.summary_baseline_sums,
            }
            for alias, l in transform.ledgers.items()
        },
        "regions": regions,
        "warnings": transform.warnings,
    }
