from __future__ import annotations

import datetime as dt
import re
from copy import copy
from decimal import Decimal
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.formula.tokenizer import Token, Tokenizer
from openpyxl.formula.translate import Translator
from openpyxl.utils import column_index_from_string, coordinate_to_tuple, get_column_letter
from openpyxl.worksheet.cell_range import CellRange
from openpyxl.worksheet.worksheet import Worksheet

from .spec import CellMapping, ColumnMapping, TargetRegionSpec
from .transformer import TransformResult, format_string_cell

CELL_REF_RE = re.compile(r"^(\$?)([A-Z]{1,3})(\$?)([1-9][0-9]{0,6})$", re.IGNORECASE)
EXTERNAL_LINK_RE = re.compile(r"\[[^\]]+\]|WEBSERVICE\(|RTD\(|CALL\(|REGISTER\.ID\(", re.IGNORECASE)


def _copy_cell_style(src_cell: Any, dst_cell: Any) -> None:
    if src_cell.has_style:
        dst_cell.font = copy(src_cell.font)
        dst_cell.border = copy(src_cell.border)
        dst_cell.fill = copy(src_cell.fill)
        dst_cell.number_format = src_cell.number_format
        dst_cell.protection = copy(src_cell.protection)
        dst_cell.alignment = copy(src_cell.alignment)


def _split_sheet_prefix(ref: str) -> tuple[str | None, str]:
    if "!" not in ref:
        return None, ref
    prefix, body = ref.rsplit("!", 1)
    return prefix, body


def _unquote_sheet(prefix: str) -> str:
    if prefix.startswith("'") and prefix.endswith("'"):
        return prefix[1:-1].replace("''", "'")
    return prefix


def _shift_cell_token(part: str, insert_after_row: int, delta: int) -> str:
    m = CELL_REF_RE.match(part)
    if not m:
        return part
    c_abs, col, r_abs, row_str = m.groups()
    row_num = int(row_str)
    if row_num > insert_after_row:
        return f"{c_abs}{col}{r_abs}{row_num + delta}"
    return part


def shift_formula_for_row_expansion(
    formula: str,
    target_sheet: str,
    current_sheet: str,
    template_row: int,
    delta: int,
) -> str:
    """Shift and expand range references in a formula when delta rows are inserted below template_row."""
    if delta == 0 or not formula.startswith("="):
        return formula
    tok = Tokenizer(formula)
    out: list[str] = ["="]
    for token in tok.items:
        if token.type == Token.OPERAND and token.subtype == Token.RANGE:
            prefix, body = _split_sheet_prefix(token.value)
            ref_sheet = _unquote_sheet(prefix) if prefix is not None else current_sheet
            if ref_sheet.casefold() != target_sheet.casefold():
                out.append(token.value)
                continue
            if ":" in body:
                left, right = body.split(":", 1)
                ml = CELL_REF_RE.match(left)
                mr = CELL_REF_RE.match(right)
                if ml and mr:
                    l_row = int(ml.group(4))
                    r_row = int(mr.group(4))
                    if l_row <= template_row <= r_row:
                        # Range covers the template row: expand bottom boundary to include inserted rows.
                        new_right = f"{mr.group(1)}{mr.group(2)}{mr.group(3)}{r_row + delta}"
                        new_body = f"{left}:{new_right}"
                    elif l_row > template_row and r_row > template_row:
                        new_left = f"{ml.group(1)}{ml.group(2)}{ml.group(3)}{l_row + delta}"
                        new_right = f"{mr.group(1)}{mr.group(2)}{mr.group(3)}{r_row + delta}"
                        new_body = f"{new_left}:{new_right}"
                    else:
                        new_body = body
                    out.append(f"{prefix}!{new_body}" if prefix is not None else new_body)
                    continue
            new_body = _shift_cell_token(body, template_row, delta)
            out.append(f"{prefix}!{new_body}" if prefix is not None else new_body)
        else:
            out.append(token.value)
    return "".join(out)


def _translate_row_formula(formula: str, origin_coord: str, target_coord: str) -> str:
    try:
        return Translator(formula, origin=origin_coord).translate_formula(target_coord)
    except Exception:
        # Deterministic fallback via tokenizer shifting non-absolute row refs.
        origin_row, _ = coordinate_to_tuple(origin_coord)
        target_row, _ = coordinate_to_tuple(target_coord)
        diff = target_row - origin_row
        tok = Tokenizer(formula)
        out: list[str] = ["="]
        for token in tok.items:
            if token.type == Token.OPERAND and token.subtype == Token.RANGE:
                prefix, body = _split_sheet_prefix(token.value)
                parts = body.split(":")
                shifted_parts = []
                for part in parts:
                    m = CELL_REF_RE.match(part)
                    if m and m.group(3) != "$":
                        shifted_parts.append(f"{m.group(1)}{m.group(2)}{int(m.group(4)) + diff}")
                    else:
                        shifted_parts.append(part)
                new_body = ":".join(shifted_parts)
                out.append(f"{prefix}!{new_body}" if prefix is not None else new_body)
            else:
                out.append(token.value)
        return "".join(out)


def _write_typed_cell(cell: Any, value: Any, mapping: ColumnMapping | CellMapping) -> None:
    if isinstance(cell, openpyxl.cell.cell.MergedCell) or cell.data_type == "f":
        raise ValueError(f"refusing to overwrite formula or merged cell at {cell.parent.title}!{cell.coordinate}")
    if value is None:
        cell.value = None
        return
    target_type = mapping.target_type
    if target_type == "string":
        text = format_string_cell(value)
        if text is not None and len(text) > 32767:
            raise ValueError(f"text exceeds Excel cell limit at {cell.parent.title}!{cell.coordinate}")
        cell.value = text
        cell.data_type = "s"
        # Protect leading zeros and >=15 digit IDs from Excel numeric coercion.
        if text and (
            (len(text) > 1 and text.startswith("0") and text.isdigit())
            or (text.isdigit() and len(text) >= 15)
        ):
            cell.number_format = "@"
        return
    if isinstance(value, Decimal):
        cell.value = value
        if mapping.scale is not None and cell.number_format == "General":
            cell.number_format = "0" if mapping.scale == 0 else "0." + "0" * mapping.scale
        return
    if isinstance(value, (dt.date, dt.datetime)):
        cell.value = value
        if cell.number_format == "General":
            cell.number_format = "yyyy-mm-dd"
        return
    cell.value = value


def _scan_workbook_security(wb: openpyxl.Workbook) -> None:
    if getattr(wb, "_external_links", None):
        raise ValueError("template contains forbidden external workbook links")
    for ws in wb.worksheets:
        for cell in ws._cells.values():
            if cell.data_type != "f":
                continue
            val = cell.value
            if not isinstance(val, str):
                raise ValueError(f"unsupported formula at {ws.title}!{cell.coordinate}")
            if EXTERNAL_LINK_RE.search(val):
                raise ValueError(f"template contains forbidden external formula at {ws.title}!{cell.coordinate}")


def _expand_sheet_rows_safely(
    wb: openpyxl.Workbook,
    ws: Worksheet,
    template_row: int,
    row_count: int,
    preserve_formula_cols: set[str],
) -> int:
    """Safely expand template_row to hold row_count rows while shifting merges, CF, DV, and formulas."""
    if row_count <= 1:
        return 0
    delta = row_count - 1
    if ws.max_row + delta > 1_048_576:
        raise ValueError(f"expansion exceeds Excel row limit on {ws.title}")

    # 1. Capture merged ranges intersecting or below template_row.
    below_merges: list[tuple[int, int, int, int]] = []
    template_row_merges: list[tuple[int, int]] = []
    for rng in list(ws.merged_cells.ranges):
        if rng.min_row > template_row:
            below_merges.append((rng.min_row, rng.min_col, rng.max_row, rng.max_col))
            ws.unmerge_cells(str(rng))
        elif rng.min_row == template_row and rng.max_row == template_row:
            template_row_merges.append((rng.min_col, rng.max_col))
        elif rng.min_row <= template_row < rng.max_row:
            raise ValueError(f"cannot expand through vertical merged range {ws.title}!{rng}")

    # 2. Capture and shift conditional formatting & data validation ranges.
    shifted_cf: list[tuple[str, list[Any]]] = []
    for cf in list(ws.conditional_formatting):
        new_sqref = []
        for rng in cf.sqref.ranges:
            if rng.min_row <= template_row <= rng.max_row:
                new_sqref.append(
                    str(CellRange(min_col=rng.min_col, min_row=rng.min_row, max_col=rng.max_col, max_row=rng.max_row + delta))
                )
            elif rng.min_row > template_row:
                new_sqref.append(
                    str(CellRange(min_col=rng.min_col, min_row=rng.min_row + delta, max_col=rng.max_col, max_row=rng.max_row + delta))
                )
            else:
                new_sqref.append(str(rng))
        shifted_cf.append((" ".join(new_sqref), list(cf.rules)))

    for dv in ws.data_validations.dataValidation:
        new_dv_ranges = []
        for rng in dv.sqref.ranges:
            if rng.min_row <= template_row <= rng.max_row:
                new_dv_ranges.append(
                    str(CellRange(min_col=rng.min_col, min_row=rng.min_row, max_col=rng.max_col, max_row=rng.max_row + delta))
                )
            elif rng.min_row > template_row:
                new_dv_ranges.append(
                    str(CellRange(min_col=rng.min_col, min_row=rng.min_row + delta, max_col=rng.max_col, max_row=rng.max_row + delta))
                )
            else:
                new_dv_ranges.append(str(rng))
        dv.sqref = " ".join(new_dv_ranges)

    # 3. Shift references to this sheet from formulas at any position.
    sheet_title = ws.title
    for scope, names in [(sheet_title, wb.defined_names), *((sheet.title, sheet.defined_names) for sheet in wb.worksheets)]:
        for name in names.values():
            if name.type == "RANGE" and name.attr_text:
                for destination, coord in name.destinations:
                    cell_ref = CELL_REF_RE.fullmatch(coord)
                    if destination.casefold() == sheet_title.casefold() and cell_ref and int(cell_ref[4]) == template_row:
                        raise ValueError(
                            f"cannot expand named single-cell reference {name.name} at {sheet_title}!{coord}; "
                            "use an explicit range for a named data column"
                        )
                updated = shift_formula_for_row_expansion(
                    "=" + name.attr_text, sheet_title, scope, template_row, delta,
                )
                name.attr_text = updated[1:]
    for other_ws in wb.worksheets:
        for cell in other_ws._cells.values():
            if cell.data_type != "f":
                continue
            cell.value = shift_formula_for_row_expansion(
                cell.value,
                target_sheet=sheet_title,
                current_sheet=other_ws.title,
                template_row=template_row,
                delta=delta,
            )

    # 4. Snapshot template row formulas, styles, and row height.
    max_col = ws.max_column
    template_dimension = ws.row_dimensions.get(template_row)
    template_formulas: dict[int, str] = {}
    for c_idx in range(1, max_col + 1):
        val = ws.cell(row=template_row, column=c_idx).value
        col_letter = get_column_letter(c_idx)
        if isinstance(val, str) and val.startswith("=") and (col_letter in preserve_formula_cols or not preserve_formula_cols):
            template_formulas[c_idx] = val

    # 5. Insert rows below template_row.
    ws.insert_rows(template_row + 1, amount=delta)
    for index in sorted(ws.row_dimensions, reverse=True):
        if index > template_row:
            dim = ws.row_dimensions.pop(index)
            dim.index = index + delta
            ws.row_dimensions[dim.index] = dim

    # 6. Restore shifted merges and replicate horizontal merges on newly inserted rows.
    for min_r, min_c, max_r, max_c in below_merges:
        ws.merge_cells(
            start_row=min_r + delta,
            start_column=min_c,
            end_row=max_r + delta,
            end_column=max_c,
        )
    for offset in range(1, delta + 1):
        new_row = template_row + offset
        if template_dimension is not None:
            dim = copy(template_dimension)
            dim.index = new_row
            ws.row_dimensions[new_row] = dim
        for min_c, max_c in template_row_merges:
            ws.merge_cells(start_row=new_row, start_column=min_c, end_row=new_row, end_column=max_c)
        for c_idx in range(1, max_col + 1):
            src_cell = ws.cell(row=template_row, column=c_idx)
            dst_cell = ws.cell(row=new_row, column=c_idx)
            _copy_cell_style(src_cell, dst_cell)
            if c_idx in template_formulas:
                col_letter = get_column_letter(c_idx)
                dst_cell.value = _translate_row_formula(
                    template_formulas[c_idx],
                    origin_coord=f"{col_letter}{template_row}",
                    target_coord=f"{col_letter}{new_row}",
                )

    # 7. Rebuild shifted conditional formatting cleanly.
    if shifted_cf:
        ws.conditional_formatting._cf_rules.clear()
        for sqref_str, rules in shifted_cf:
            for rule in rules:
                ws.conditional_formatting.add(sqref_str, rule)

    return delta


def shifted_row(sheet: str, row: int, insertions: dict[str, list[tuple[int, int]]]) -> int:
    return row + sum(delta for after, delta in insertions.get(sheet, []) if row > after)


def write_output_workbook(
    template_path: Path,
    output_path: Path,
    transform: TransformResult,
) -> dict[str, Any]:
    wb = openpyxl.load_workbook(template_path, data_only=False)
    _scan_workbook_security(wb)

    try:
        return _write_regions(wb, output_path, transform)
    finally:
        wb.close()


def _write_regions(wb: openpyxl.Workbook, output_path: Path, transform: TransformResult) -> dict[str, Any]:
    region_meta: dict[int, dict[str, Any]] = {}
    insertions: dict[str, list[tuple[int, int]]] = {}
    occupied: dict[tuple[str, str], list[tuple[int, int]]] = {}

    def claim(sheet: str, col: str, first: int, last: int) -> None:
        ranges = occupied.setdefault((sheet, col), [])
        if any(first <= end and start <= last for start, end in ranges):
            raise ValueError(f"overlapping writes on {sheet}!{col}{first}:{col}{last}")
        ranges.append((first, last))

    ordered = sorted(enumerate(transform.region_outputs), key=lambda item: (
        item[1]["region"].sheet, item[1]["region"].start_row or 1_048_577,
    ))
    for index, ro in ordered:
        region: TargetRegionSpec = ro["region"]
        if region.sheet not in wb.sheetnames:
            raise KeyError(f"target template sheet not found: {region.sheet}")
        ws = wb[region.sheet]
        if region.write_mode == "cell_map":
            for mapping in region.cell_mappings:
                r_idx, c_idx = coordinate_to_tuple(mapping.cell)
                row = shifted_row(region.sheet, r_idx, insertions)
                claim(region.sheet, get_column_letter(c_idx), row, row)
                _write_typed_cell(ws.cell(row=row, column=c_idx), ro["cell_values"][mapping.cell], mapping)
            region_meta[index] = {"sheet": region.sheet, "writeMode": "cell_map", "cellsWritten": len(ro["cell_values"])}
            continue

        df_out = ro["dataframe"]
        row_count = ro["row_count"]
        assert region.start_row is not None
        start_row = shifted_row(region.sheet, region.start_row, insertions)
        preserved = set(region.preserve_formula_columns)

        delta = 0
        end_row = start_row + max(row_count, 1) - 1
        if region.write_mode == "expand_rows":
            if row_count > 1 and any(
                end >= start_row for (sheet, _), ranges in occupied.items()
                if sheet == region.sheet for _, end in ranges
            ):
                raise ValueError(f"cannot expand through previously mapped rows on {region.sheet}!{start_row}")
            delta = _expand_sheet_rows_safely(wb, ws, start_row, row_count, preserved)
            if delta:
                insertions.setdefault(region.sheet, []).append((region.start_row, delta))
        else:
            assert region.end_row is not None
            end_row = shifted_row(region.sheet, region.end_row, insertions)
            if row_count > end_row - start_row + 1:
                raise ValueError(
                    f"overwrite_range {region.sheet} rows {start_row}..{end_row} cannot hold {row_count} rows"
                )

        for mapping in region.column_mappings:
            claim(region.sheet, mapping.target_col, start_row, end_row)
            c_idx = column_index_from_string(mapping.target_col)
            values = list(df_out[mapping.target_col])
            for offset, row in enumerate(range(start_row, end_row + 1)):
                _write_typed_cell(ws.cell(row=row, column=c_idx), values[offset] if offset < row_count else None, mapping)

        region_meta[index] = {
            "sheet": region.sheet,
            "writeMode": region.write_mode,
            "startRow": start_row,
            "endRow": end_row,
            "rowsWritten": row_count,
            "insertedRows": delta,
        }

    # Ensure Excel and LibreOffice recalculate all formulas cleanly on open.
    wb.calculation.fullCalcOnLoad = True
    wb.save(output_path)
    return {"regions": [region_meta[i] for i in range(len(region_meta))], "insertions": insertions}
