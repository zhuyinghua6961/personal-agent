from __future__ import annotations

import csv
import hashlib
import io
import json
import re
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.utils import get_column_letter
from python_calamine import CalamineWorkbook

SUMMARY_PATTERNS = re.compile(
    r"(?:^|\s|[:：])(合计|小计|总计|汇总|合\s*计|小\s*计|总\s*计|total|subtotal|grand\s+total)(?:$|\s|[:：\(\（])",
    re.IGNORECASE,
)
UNIT_HINT_PATTERN = re.compile(
    r"(?:单位|币种|货币|unit|currency)\s*[:：]?\s*([^\s,，。；;]{1,24})",
    re.IGNORECASE,
)
OPENPYXL_STRUCTURE_LIMIT_BYTES = 15 * 1024 * 1024


def _cell_preview(value: Any) -> str:
    if value is None:
        return ""
    text = str(value).strip()
    if len(text) > 120:
        return text[:117] + "..."
    return text


def _detect_csv_encoding(raw: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            raw.decode(enc)
            return enc
        except UnicodeDecodeError:
            continue
    return "utf-8"


def _detect_csv_delimiter(sample: str) -> str:
    first_lines = "\n".join(sample.splitlines()[:10])
    try:
        dialect = csv.Sniffer().sniff(first_lines, delimiters=",\t;|")
        return dialect.delimiter
    except csv.Error:
        return ","


def read_csv(path: Path) -> tuple[Any, str, str]:
    raw = path.read_bytes()
    encoding = _detect_csv_encoding(raw)
    text = raw.decode(encoding)
    delimiter = _detect_csv_delimiter(text[:16384])
    return csv.reader(io.StringIO(text, newline=""), delimiter=delimiter, strict=True), encoding, delimiter


def _looks_like_summary_row(row_vals: list[Any], formula_cols: list[str] | None = None) -> bool:
    non_empty = [str(v).strip() for v in row_vals if v is not None and str(v).strip() != ""]
    if not non_empty:
        return False
    # Check first three populated text cells for summary keywords.
    for text in non_empty[:3]:
        if SUMMARY_PATTERNS.search(text):
            return True
    if formula_cols:
        # Rows with SUM/SUBTOTAL formulas and sparse leading columns are likely totals.
        if any(f.upper().startswith(("=SUM(", "=SUBTOTAL(")) for f in formula_cols):
            if len(non_empty) < max(2, len(row_vals) // 2):
                return True
    return False


def _detect_header_block(rows: list[list[Any]], merged_ranges: list[tuple[int, int, int, int]]) -> tuple[list[int], int]:
    """Heuristic detection of preamble, multi-row headers, and data start row (1-based)."""
    if not rows:
        return [1], 2
    max_scan = min(len(rows), 15)
    # Find rows with highest string-header density (excluding single-cell banner titles).
    col_counts = [sum(1 for c in rows[i] if c is not None and str(c).strip() != "") for i in range(max_scan)]
    max_cols = max(col_counts) if col_counts else 0
    if max_cols == 0:
        return [1], 2

    # First row that reaches at least half of max width (or >=2 cells) is candidate header start.
    header_start = 1
    for idx in range(max_scan):
        count = col_counts[idx]
        if count >= max(2, max_cols // 2):
            header_start = idx + 1
            break
    # Check if merged ranges span downward from header_start (multi-row header).
    header_end = header_start
    changed = True
    while changed:
        changed = False
        for min_r, _min_c, max_r, _max_c in merged_ranges:
            if min_r <= header_end < max_r and max_r - header_start <= 4:
                header_end = max_r
                changed = True
    # Also check if row immediately below header_end is all strings with no digits-only values
    # while header_end has horizontal merges spanning multiple columns.
    has_horiz_merge = any(
        min_r <= header_end <= max_r and max_c > min_c
        for min_r, min_c, max_r, max_c in merged_ranges
    )
    if has_horiz_merge and header_end < max_scan:
        next_row = rows[header_end]  # 0-based index of (header_end + 1)
        non_empty = [v for v in next_row if v is not None and str(v).strip() != ""]
        if non_empty and all(isinstance(v, str) and not _is_numeric_text(v) for v in non_empty):
            header_end += 1

    header_rows = list(range(header_start, header_end + 1))
    return header_rows, header_end + 1


def _is_numeric_text(val: str) -> bool:
    cleaned = val.strip().replace(",", "").replace("¥", "").replace("$", "").replace("%", "")
    if cleaned.startswith("(") and cleaned.endswith(")"):
        cleaned = "-" + cleaned[1:-1]
    try:
        float(cleaned)
        return True
    except ValueError:
        return False


def build_header_paths(
    rows: list[list[Any]],
    header_rows: list[int],
    merged_ranges: list[tuple[int, int, int, int]],
    max_cols: int,
) -> list[dict[str, str]]:
    """Expand merged cells across header_rows and build normalized column paths."""
    grid: dict[tuple[int, int], str] = {}
    for r in header_rows:
        row_vals = rows[r - 1] if r - 1 < len(rows) else []
        for c in range(1, max_cols + 1):
            val = row_vals[c - 1] if c - 1 < len(row_vals) else None
            grid[(r, c)] = "" if val is None else str(val).strip()

    # Propagate top-left value of every merged range intersecting header_rows.
    for min_r, min_c, max_r, max_c in merged_ranges:
        if max_r < header_rows[0] or min_r > header_rows[-1]:
            continue
        top_val = grid.get((min_r, min_c), "")
        if top_val == "" and min_r - 1 < len(rows) and min_c - 1 < len(rows[min_r - 1]):
            raw = rows[min_r - 1][min_c - 1]
            top_val = "" if raw is None else str(raw).strip()
        for r in range(max(min_r, header_rows[0]), min(max_r, header_rows[-1]) + 1):
            for c in range(max(min_c, 1), min(max_c, max_cols) + 1):
                if grid.get((r, c), "") == "":
                    grid[(r, c)] = top_val

    headers: list[dict[str, str]] = []
    seen_names: dict[str, int] = {}
    for c in range(1, max_cols + 1):
        parts: list[str] = []
        for r in header_rows:
            text = grid.get((r, c), "")
            if text and (not parts or parts[-1] != text):
                parts.append(text)
        col_letter = get_column_letter(c)
        name = " > ".join(parts) if parts else f"Column_{col_letter}"
        count = seen_names.get(name, 0) + 1
        seen_names[name] = count
        unique_name = name if count == 1 else f"{name}_{count}"
        headers.append({"col": col_letter, "name": unique_name})
    return headers


def _compute_fingerprint(sheets_summary: list[dict[str, Any]]) -> str:
    payload = [
        {
            "name": s["name"],
            "headers": [h["name"].strip().lower() for h in s["headers"]],
            "headerRows": s["detectedHeaderRows"],
        }
        for s in sheets_summary
    ]
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def inspect_file(file_id: str, filename: str, path: Path, kind: str) -> dict[str, Any]:
    if kind == "csv":
        return _inspect_csv(file_id, filename, path)
    return _inspect_excel(file_id, filename, path, kind)


def _inspect_csv(file_id: str, filename: str, path: Path) -> dict[str, Any]:
    reader, encoding, delimiter = read_csv(path)

    rows_head: list[list[Any]] = []
    rows_tail: list[tuple[int, list[Any]]] = []
    summary_rows: list[int] = []
    unit_hints: list[str] = []
    total_rows = 0
    max_cols = 0

    for idx, row in enumerate(reader, start=1):
        total_rows = idx
        if len(row) > max_cols:
            max_cols = len(row)
        if idx <= 25:
            rows_head.append(row)
            for cell in row[:6]:
                for m in UNIT_HINT_PATTERN.finditer(cell):
                    hint = m.group(0).strip()
                    if hint not in unit_hints:
                        unit_hints.append(hint)
        if idx > 1 and _looks_like_summary_row(row):
            if len(summary_rows) < 20:
                summary_rows.append(idx)
        rows_tail.append((idx, row))
        if len(rows_tail) > 5:
            rows_tail.pop(0)

    header_rows, data_start = _detect_header_block(rows_head, [])
    headers = build_header_paths(rows_head, header_rows, [], min(max_cols, 128))
    sample_start_idx = data_start - 1
    sample_rows = [
        {"row": r_idx, "values": [_cell_preview(v) for v in row[: len(headers)]]}
        for r_idx, row in enumerate(rows_head[sample_start_idx : sample_start_idx + 5], start=data_start)
    ]
    tail_rows = [
        {"row": r_idx, "values": [_cell_preview(v) for v in row[: len(headers)]]}
        for r_idx, row in rows_tail[-3:]
    ]
    sheet_info = {
        "name": "CSV",
        "rowCount": total_rows,
        "colCount": max_cols,
        "detectedHeaderRows": header_rows,
        "detectedDataStartRow": data_start,
        "headers": headers,
        "mergedRanges": [],
        "hiddenRowCount": 0,
        "hiddenColCount": 0,
        "formulaColumns": [],
        "footerFormulaRows": [],
        "candidateSummaryRows": summary_rows,
        "unitHints": unit_hints[:6],
        "sampleRows": sample_rows,
        "tailRows": tail_rows,
    }
    return {
        "fileId": file_id,
        "filename": filename,
        "kind": "csv",
        "encoding": encoding,
        "delimiter": delimiter,
        "sheets": [sheet_info],
        "structuralFingerprint": _compute_fingerprint([sheet_info]),
    }


def _inspect_excel(file_id: str, filename: str, path: Path, kind: str) -> dict[str, Any]:
    file_size = path.stat().st_size
    cal_wb = CalamineWorkbook.from_path(str(path))
    sheet_names = list(cal_wb.sheet_names)

    # Load structural metadata via openpyxl for .xlsx files under size threshold.
    ox_wb = None
    if kind == "xlsx" and file_size <= OPENPYXL_STRUCTURE_LIMIT_BYTES:
        try:
            ox_wb = openpyxl.load_workbook(path, data_only=False, read_only=False)
        except Exception:
            ox_wb = None

    sheets_out: list[dict[str, Any]] = []
    for name in sheet_names[:16]:
        cal_sheet = cal_wb.get_sheet_by_name(name)
        all_rows = cal_sheet.to_python(skip_empty_area=False)
        total_rows = len(all_rows)
        max_cols = max((len(r) for r in all_rows[:200]), default=0)
        if total_rows > 200:
            max_cols = max(max_cols, max((len(r) for r in all_rows[-20:]), default=0))

        merged_ranges: list[tuple[int, int, int, int]] = []
        merged_labels: list[str] = []
        hidden_rows = 0
        hidden_cols = 0
        formula_cols: set[str] = set()
        footer_formula_rows: list[dict[str, Any]] = []
        text_formatted_cols: set[str] = set()
        unit_hints: list[str] = []

        if ox_wb is not None and name in ox_wb.sheetnames:
            ws = ox_wb[name]
            for rng in ws.merged_cells.ranges:
                merged_ranges.append((rng.min_row, rng.min_col, rng.max_row, rng.max_col))
                if len(merged_labels) < 40:
                    merged_labels.append(str(rng))
            hidden_rows = sum(1 for dim in ws.row_dimensions.values() if dim.hidden)
            hidden_cols = sum(1 for dim in ws.column_dimensions.values() if dim.hidden)
            # Scan header + first 30 rows + last 15 rows for formulas & text number formats.
            scan_rows = sorted(
                set(range(1, min(ws.max_row, 35) + 1))
                | set(range(max(1, ws.max_row - 14), ws.max_row + 1))
            )
            for r_idx in scan_rows:
                row_formulas: dict[str, str] = {}
                for c_idx in range(1, min(ws.max_column, 128) + 1):
                    cell = ws.cell(row=r_idx, column=c_idx)
                    col_letter = get_column_letter(c_idx)
                    if cell.number_format == "@":
                        text_formatted_cols.add(col_letter)
                    if isinstance(cell.value, str) and cell.value.startswith("="):
                        row_formulas[col_letter] = cell.value[:120]
                        if r_idx <= 35:
                            formula_cols.add(col_letter)
                if row_formulas and any(
                    f.upper().startswith(("=SUM(", "=SUBTOTAL(", "=AVERAGE("))
                    for f in row_formulas.values()
                ):
                    footer_formula_rows.append({"row": r_idx, "formulas": row_formulas})

        rows_head = all_rows[:30]
        for row in rows_head[:10]:
            for cell in row[:12]:
                if isinstance(cell, str):
                    for m in UNIT_HINT_PATTERN.finditer(cell):
                        hint = m.group(0).strip()
                        if hint not in unit_hints:
                            unit_hints.append(hint)

        header_rows, data_start = _detect_header_block(rows_head, merged_ranges)
        headers = build_header_paths(rows_head, header_rows, merged_ranges, min(max_cols, 128))

        summary_rows: list[int] = []
        for idx, row in enumerate(all_rows, start=1):
            if idx < data_start:
                continue
            if _looks_like_summary_row(row):
                summary_rows.append(idx)
                if len(summary_rows) >= 25:
                    break

        sample_rows = [
            {"row": r_idx, "values": [_cell_preview(v) for v in row[: len(headers)]]}
            for r_idx, row in enumerate(all_rows[data_start - 1 : data_start + 4], start=data_start)
        ]
        tail_start = max(1, total_rows - 2)
        tail_rows = [
            {"row": r_idx, "values": [_cell_preview(v) for v in row[: len(headers)]]}
            for r_idx, row in enumerate(all_rows[tail_start - 1 :], start=tail_start)
        ]

        sheets_out.append({
            "name": name,
            "rowCount": total_rows,
            "colCount": max_cols,
            "detectedHeaderRows": header_rows,
            "detectedDataStartRow": data_start,
            "headers": headers,
            "mergedRanges": merged_labels,
            "hiddenRowCount": hidden_rows,
            "hiddenColCount": hidden_cols,
            "formulaColumns": sorted(formula_cols),
            "footerFormulaRows": footer_formula_rows[:10],
            "textFormattedColumns": sorted(text_formatted_cols),
            "candidateSummaryRows": summary_rows,
            "unitHints": unit_hints[:6],
            "sampleRows": sample_rows,
            "tailRows": tail_rows,
        })

    if ox_wb is not None:
        ox_wb.close()

    return {
        "fileId": file_id,
        "filename": filename,
        "kind": kind,
        "sheetCount": len(sheet_names),
        "sheets": sheets_out,
        "structuralFingerprint": _compute_fingerprint(sheets_out),
    }
