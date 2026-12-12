from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from typing import Any

import openpyxl
import pandas as pd
import pandera.pandas as pa
from python_calamine import CalamineWorkbook

from .inspector import build_header_paths, read_csv
from .safe_expr import compile_safe_expression, eval_safe_expression
from .spec import (
    ColumnMapping,
    MAX_OUTPUT_CELLS,
    MAX_OUTPUT_ROWS,
    MAX_PREVIEW_ROWS,
    MappingSpec,
    PipelineOp,
    SourceSpec,
    TargetRegionSpec,
)

CURRENCY_STRIP = re.compile(r"[\s,，¥￥$€£]")


@dataclass
class SourceLedger:
    alias: str
    file_id: str
    sheet: str
    raw_rows: int = 0
    excluded_blank_rows: int = 0
    excluded_hidden_rows: int = 0
    excluded_summary_rows: list[int] = field(default_factory=list)
    valid_rows: int = 0
    summary_baseline_sums: dict[str, str] = field(default_factory=dict)
    valid_column_sums: dict[str, str] = field(default_factory=dict)
    columns: list[str] = field(default_factory=list)


@dataclass
class TransformResult:
    tables: dict[str, pd.DataFrame]
    ledgers: dict[str, SourceLedger]
    region_outputs: list[dict[str, Any]]
    warnings: list[dict[str, Any]]
    schema_errors: list[dict[str, Any]]
    preview: dict[str, Any]
    preflight_checks: list[dict[str, Any]]


def parse_decimal_value(value: Any, parentheses_negative: bool = True) -> Decimal | None:
    if value is None:
        return None
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ValueError("non-finite decimal value")
        return value
    if isinstance(value, bool):
        raise ValueError(f"cannot parse boolean {value!r} as decimal")
    if isinstance(value, (int, float)):
        if isinstance(value, float) and pd.isna(value):
            return None
        return parse_decimal_value(Decimal(str(value)))
    text = str(value).strip()
    if text == "" or text in ("-", "--", "N/A", "null", "None"):
        return None
    negative = False
    if parentheses_negative and text.startswith("(") and text.endswith(")"):
        negative = True
        text = text[1:-1].strip()
    elif parentheses_negative and text.startswith("（") and text.endswith("）"):
        negative = True
        text = text[1:-1].strip()
    is_percent = text.endswith("%")
    if is_percent:
        text = text[:-1].strip()
    cleaned = CURRENCY_STRIP.sub("", text)
    if cleaned == "":
        return None
    try:
        dec = Decimal(cleaned)
    except InvalidOperation as exc:
        raise ValueError(f"invalid decimal literal: {value!r}") from exc
    if not dec.is_finite():
        raise ValueError("non-finite decimal value")
    if is_percent:
        dec = dec / Decimal("100")
    if negative:
        dec = -abs(dec)
    return dec


def quantize_decimal(value: Decimal, scale: int | None) -> Decimal:
    if scale is None:
        return value
    quantum = Decimal("1") if scale == 0 else Decimal("1." + "0" * scale)
    return value.quantize(quantum, rounding=ROUND_HALF_UP)


def parse_date_value(value: Any, formats: list[str] | None = None) -> dt.date | None:
    if value is None or (isinstance(value, float) and pd.isna(value)):
        return None
    if isinstance(value, dt.datetime):
        return value.date()
    if isinstance(value, dt.date):
        return value
    text = str(value).strip()
    if text == "":
        return None
    # Handle Excel serial dates stored as integer/decimal strings if explicitly numeric.
    if re.fullmatch(r"\d{5}(?:\.\d+)?", text):
        serial = int(float(text))
        if 20000 <= serial <= 80000:
            return dt.date(1899, 12, 30) + dt.timedelta(days=serial)
    candidate_formats = list(formats or []) + [
        "%Y-%m-%d",
        "%Y/%m/%d",
        "%Y.%m.%d",
        "%Y年%m月%d日",
        "%Y%m%d",
        "%m/%d/%Y",
        "%d/%m/%Y",
    ]
    base = text[:10] if len(text) > 10 and text[4:5] in ("-", "/") and text[7:8] in ("-", "/") else text
    for fmt in candidate_formats:
        for candidate in (text, base):
            try:
                return dt.datetime.strptime(candidate, fmt).date()
            except ValueError:
                continue
    raise ValueError(f"invalid date literal: {value!r}")


def format_string_cell(value: Any) -> str | None:
    if value is None or (isinstance(value, float) and pd.isna(value)):
        return None
    if isinstance(value, Decimal):
        normalized = value.normalize()
        # Avoid scientific notation like 1E+2 for whole decimals.
        return format(normalized, "f") if normalized == normalized.to_integral_value() else format(value, "f")
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, dt.datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, dt.date):
        return value.isoformat()
    return str(value)


def _summary_keyword(row_vals: list[Any], keywords: list[str]) -> str | None:
    non_empty = [str(v).strip().lower() for v in row_vals if v is not None and str(v).strip() != ""]
    if not non_empty:
        return None
    lowered_kw = sorted((k.strip().lower() for k in keywords if k.strip()), key=len, reverse=True)
    for cell_text in non_empty[:3]:
        for kw in lowered_kw:
            if cell_text == kw or cell_text.startswith(kw + ":") or cell_text.startswith(kw + "：") or cell_text.endswith(kw):
                return kw
    return None


def _load_source_table(
    src: SourceSpec,
    file_path: Path,
) -> tuple[pd.DataFrame, SourceLedger]:
    merged_ranges: list[tuple[int, int, int, int]] = []
    hidden_rows: set[int] = set()
    zero_padded_cells: dict[tuple[int, int], int] = {}
    sheet_name = src.sheet or "CSV"

    if src.kind == "csv":
        reader, _, _ = read_csv(file_path)
        all_rows: list[list[Any]] = list(reader)
    else:
        cal_wb = CalamineWorkbook.from_path(str(file_path))
        sheet_name = src.sheet or cal_wb.sheet_names[0]
        if sheet_name not in cal_wb.sheet_names:
            raise ValueError(f"sheet {sheet_name!r} not found in source {src.alias!r}")
        all_rows = cal_wb.get_sheet_by_name(sheet_name).to_python(skip_empty_area=False)

        if src.kind == "xlsx":
            ox_wb = openpyxl.load_workbook(file_path, data_only=False, read_only=False)
            try:
                if sheet_name in ox_wb.sheetnames:
                    ws = ox_wb[sheet_name]
                    for rng in ws.merged_cells.ranges:
                        merged_ranges.append((rng.min_row, rng.min_col, rng.max_row, rng.max_col))
                    for r_idx, dim in ws.row_dimensions.items():
                        if dim.hidden:
                            hidden_rows.add(int(r_idx))
                    for cell in ws._cells.values():
                        if cell.row < src.data_start_row or (src.data_end_row is not None and cell.row > src.data_end_row):
                            continue
                        if src.hidden_rows_policy == "exclude" and cell.row in hidden_rows:
                            continue
                        cached = all_rows[cell.row - 1] if cell.row <= len(all_rows) else ()
                        if cell.data_type == "e" or (
                            cell.data_type == "f" and (cell.column > len(cached) or cached[cell.column - 1] in ("", None))
                        ):
                            raise ValueError(f"source {src.alias} has an error or missing formula value at {sheet_name}!{cell.coordinate}")
                        if re.fullmatch(r"0{2,}", cell.number_format):
                            zero_padded_cells[cell.row, cell.column] = len(cell.number_format)
            finally:
                ox_wb.close()

    max_cols = max((len(r) for r in all_rows), default=0)
    headers_meta = build_header_paths(all_rows, src.header_rows, merged_ranges, max_cols)
    col_names = [h["name"] for h in headers_meta]

    ledger = SourceLedger(
        alias=src.alias,
        file_id=src.file_id,
        sheet=sheet_name,
        columns=col_names,
    )

    end_row = src.data_end_row or len(all_rows)
    string_cols = set(src.string_columns)
    records: list[dict[str, Any]] = []
    grand_total: list[Any] | None = None

    for row_num in range(src.data_start_row, min(end_row, len(all_rows)) + 1):
        row_vals = list(all_rows[row_num - 1])
        if len(row_vals) < len(col_names):
            row_vals.extend([None] * (len(col_names) - len(row_vals)))
        else:
            row_vals = row_vals[: len(col_names)]

        ledger.raw_rows += 1

        if all(v is None or (isinstance(v, str) and v.strip() == "") for v in row_vals):
            ledger.excluded_blank_rows += 1
            continue

        if src.hidden_rows_policy == "exclude" and row_num in hidden_rows:
            ledger.excluded_hidden_rows += 1
            continue

        keyword = _summary_keyword(row_vals, src.summary_keywords) if src.exclude_summary_rows else None
        if keyword:
            ledger.excluded_summary_rows.append(row_num)
            if keyword not in ("小计", "subtotal"):
                grand_total = row_vals
            continue

        record: dict[str, Any] = {"__source_row": row_num}
        for column, (col_name, val) in enumerate(zip(col_names, row_vals), 1):
            if col_name in string_cols:
                text = format_string_cell(val)
                width = zero_padded_cells.get((row_num, column))
                if width and isinstance(val, (int, float)) and not isinstance(val, bool) and text and text.lstrip("-").isdigit():
                    text = text.zfill(width + int(text.startswith("-")))
                record[col_name] = text
            else:
                record[col_name] = val
        records.append(record)

    ledger.valid_rows = len(records)
    df = pd.DataFrame(records, columns=["__source_row", *col_names], dtype=object)

    if grand_total is not None and src.use_summary_as_baseline:
        for col_name, val in zip(col_names, grand_total):
            if col_name in string_cols:
                continue
            try:
                dec = parse_decimal_value(val)
                if dec is not None:
                    ledger.summary_baseline_sums[col_name] = format(dec, "f")
            except ValueError:
                pass

    for col_name in col_names:
        if col_name in string_cols:
            continue
        total = Decimal("0")
        has_num = False
        invalid_found = False
        for val in df[col_name]:
            if val is None or (isinstance(val, str) and val.strip() == ""):
                continue
            try:
                dec = parse_decimal_value(val)
                if dec is not None:
                    total += dec
                    has_num = True
            except ValueError:
                invalid_found = True
                break
        if has_num and not invalid_found:
            ledger.valid_column_sums[col_name] = format(total, "f")

    return df, ledger


def _apply_pipeline_op(op: PipelineOp, tables: dict[str, pd.DataFrame]) -> None:
    p = op.params
    src_name = op.source
    out_name = op.output or src_name

    if op.op == "clean_number":
        assert src_name and out_name
        df = tables[src_name].copy()
        cols = p.get("columns") or ([p["column"]] if "column" in p else [])
        scale_factor = Decimal(str(p.get("scale_factor", "1")))
        parens = bool(p.get("parentheses_negative", True))
        scale = p.get("scale")
        for col in cols:
            if col not in df.columns:
                raise KeyError(f"clean_number column not found: {col}")
            cleaned = []
            for v in df[col]:
                dec = parse_decimal_value(v, parentheses_negative=parens)
                if dec is not None:
                    dec = quantize_decimal(dec * scale_factor, scale)
                cleaned.append(dec)
            df[col] = cleaned
        tables[out_name] = df
        return

    if op.op == "parse_date":
        assert src_name and out_name
        df = tables[src_name].copy()
        cols = p.get("columns") or ([p["column"]] if "column" in p else [])
        formats = p.get("formats")
        for col in cols:
            if col not in df.columns:
                raise KeyError(f"parse_date column not found: {col}")
            df[col] = [parse_date_value(v, formats) for v in df[col]]
        tables[out_name] = df
        return

    if op.op == "rename":
        assert src_name and out_name
        mapping = p.get("columns") or {}
        tables[out_name] = tables[src_name].rename(columns=mapping)
        return

    if op.op == "filter":
        assert src_name and out_name
        df = tables[src_name]
        expr = p.get("expr")
        if expr:
            tree = compile_safe_expression(str(expr))
            mask = [bool(eval_safe_expression(tree, row)) for row in df.to_dict(orient="records")]
            tables[out_name] = df.loc[mask].reset_index(drop=True)
            return
        col = p["column"]
        operator = p.get("operator", "eq")
        target = p.get("value")
        if col not in df.columns:
            raise KeyError(f"filter column not found: {col}")

        def _match(val: Any) -> bool:
            if operator == "not_blank":
                return val is not None and str(val).strip() != ""
            if operator == "blank":
                return val is None or str(val).strip() == ""
            if operator == "eq":
                return str(val).strip() == str(target).strip()
            if operator == "neq":
                return str(val).strip() != str(target).strip()
            if operator == "in":
                return str(val).strip() in [str(x).strip() for x in (target or [])]
            if operator == "contains":
                return val is not None and str(target) in str(val)
            ld = parse_decimal_value(val)
            rd = parse_decimal_value(target)
            if ld is None or rd is None:
                return False
            if operator == "gt":
                return ld > rd
            if operator == "gte":
                return ld >= rd
            if operator == "lt":
                return ld < rd
            if operator == "lte":
                return ld <= rd
            raise ValueError(f"unsupported filter operator: {operator}")

        mask = [_match(v) for v in df[col]]
        tables[out_name] = df.loc[mask].reset_index(drop=True)
        return

    if op.op == "unpivot":
        assert src_name and out_name
        df = tables[src_name]
        id_vars = list(p["id_vars"])
        value_vars = list(p["value_vars"])
        var_name = str(p.get("var_name", "variable"))
        value_name = str(p.get("value_name", "value"))
        drop_blank = bool(p.get("drop_blank_values", False))
        melted = pd.melt(df, id_vars=id_vars, value_vars=value_vars, var_name=var_name, value_name=value_name)
        if drop_blank:
            melted = melted[melted[value_name].apply(lambda v: v is not None and str(v).strip() != "")]
        tables[out_name] = melted.reset_index(drop=True)
        return

    if op.op == "pivot":
        assert src_name and out_name
        df = tables[src_name].copy()
        index_cols = list(p["index"])
        columns_col = str(p["columns"])
        values_col = str(p["values"])
        agg_fn = str(p.get("agg", "sum"))
        # Use exact Decimal aggregation for sum.
        grouped: dict[tuple[Any, ...], dict[str, Decimal]] = {}
        pivoted_cols: list[str] = []
        for row in df.to_dict(orient="records"):
            key = tuple(row[c] for c in index_cols)
            col_val = str(row[columns_col])
            if col_val not in pivoted_cols:
                pivoted_cols.append(col_val)
            bucket = grouped.setdefault(key, {})
            val = parse_decimal_value(row[values_col]) or Decimal("0")
            if agg_fn == "sum":
                bucket[col_val] = bucket.get(col_val, Decimal("0")) + val
            elif agg_fn == "first":
                bucket.setdefault(col_val, val)
            else:
                raise ValueError(f"unsupported pivot agg: {agg_fn}")
        out_rows = []
        for key, bucket in grouped.items():
            rec = {c: v for c, v in zip(index_cols, key)}
            for pc in pivoted_cols:
                rec[pc] = bucket.get(pc, Decimal("0"))
            out_rows.append(rec)
        tables[out_name] = pd.DataFrame(out_rows)
        return

    if op.op == "join":
        left_name = p["left"]
        right_name = p["right"]
        out_name = op.output or left_name
        how = p.get("how", "left")
        left_on = p["left_on"] if isinstance(p["left_on"], list) else [p["left_on"]]
        right_on = p["right_on"] if isinstance(p["right_on"], list) else [p["right_on"]]
        if not left_on or len(left_on) != len(right_on):
            raise ValueError("join requires matching non-empty left_on and right_on keys")
        suffixes = tuple(p.get("suffixes", ("", "_right")))
        ldf = tables[left_name].copy()
        rdf = tables[right_name].copy()
        # Normalize join keys as stripped strings to preserve leading zeros.
        join_keys_l = []
        join_keys_r = []
        for idx, (lc, rc) in enumerate(zip(left_on, right_on)):
            lk = f"__jk_l_{idx}"
            rk = f"__jk_r_{idx}"
            ldf[lk] = [(format_string_cell(v) or "").strip() for v in ldf[lc]]
            rdf[rk] = [(format_string_cell(v) or "").strip() for v in rdf[rc]]
            join_keys_l.append(lk)
            join_keys_r.append(rk)
        if "__source_row" in rdf.columns:
            rdf = rdf.drop(columns=["__source_row"])
        if ldf[join_keys_l].eq("").any(axis=None) or rdf[join_keys_r].eq("").any(axis=None):
            raise ValueError("join key contains blank values")
        merged = pd.merge(
            ldf, rdf, how=how, left_on=join_keys_l, right_on=join_keys_r, suffixes=suffixes,
            validate="many_to_one" if op.expected_output_rows is None else None,
        )
        merged = merged.drop(columns=[c for c in join_keys_l + join_keys_r if c in merged.columns])
        tables[out_name] = merged.reset_index(drop=True)
        return

    if op.op == "union":
        sources = list(p["sources"])
        out_name = op.output or sources[0]
        frames = [tables[s].copy() for s in sources]
        tables[out_name] = pd.concat(frames, ignore_index=True)
        return

    if op.op == "lookup":
        assert src_name and out_name
        df = tables[src_name].copy()
        col = p["column"]
        target_col = p.get("target", col)
        mapping = {str(k).strip(): v for k, v in (p.get("map") or {}).items()}
        default = p.get("default", "__KEEP__")
        out_vals = []
        for v in df[col]:
            key = "" if v is None else str(v).strip()
            if key in mapping:
                out_vals.append(mapping[key])
            elif default == "__KEEP__":
                out_vals.append(v)
            else:
                out_vals.append(default)
        df[target_col] = out_vals
        tables[out_name] = df
        return

    if op.op == "derive":
        assert src_name and out_name
        df = tables[src_name].copy()
        target_col = str(p["target"])
        tree = compile_safe_expression(str(p["expr"]))
        records = df.to_dict(orient="records")
        df[target_col] = [eval_safe_expression(tree, rec) for rec in records]
        tables[out_name] = df
        return

    if op.op == "aggregate":
        assert src_name and out_name
        df = tables[src_name]
        group_by = list(p["group_by"])
        aggs = dict(p["aggs"])  # {"out_col": {"col": "amount", "fn": "sum"}}
        buckets: dict[tuple[Any, ...], list[dict[str, Any]]] = {}
        for row in df.to_dict(orient="records"):
            key = tuple(row[c] for c in group_by)
            buckets.setdefault(key, []).append(row)
        out_rows = []
        for key, group_rows in buckets.items():
            rec = {c: v for c, v in zip(group_by, key)}
            for out_col, cfg in aggs.items():
                col = cfg["col"]
                fn = cfg.get("fn", "sum")
                vals = [r.get(col) for r in group_rows if r.get(col) is not None and str(r.get(col)).strip() != ""]
                if fn == "sum":
                    rec[out_col] = sum((parse_decimal_value(v) or Decimal("0") for v in vals), Decimal("0"))
                elif fn == "count":
                    rec[out_col] = Decimal(len(group_rows))
                elif fn == "first":
                    rec[out_col] = vals[0] if vals else None
                elif fn == "min":
                    rec[out_col] = min((parse_decimal_value(v) for v in vals if parse_decimal_value(v) is not None), default=None)
                elif fn == "max":
                    rec[out_col] = max((parse_decimal_value(v) for v in vals if parse_decimal_value(v) is not None), default=None)
                else:
                    raise ValueError(f"unsupported aggregate fn: {fn}")
            out_rows.append(rec)
        tables[out_name] = pd.DataFrame(out_rows)
        return

    if op.op == "sort":
        assert src_name and out_name
        df = tables[src_name]
        by = p["by"] if isinstance(p["by"], list) else [p["by"]]
        ascending = p.get("ascending", True)
        tables[out_name] = df.sort_values(by=by, ascending=ascending, kind="mergesort").reset_index(drop=True)
        return

    raise ValueError(f"unsupported pipeline op: {op.op}")


def _coerce_column_values(values: list[Any], mapping: ColumnMapping) -> tuple[list[Any], list[dict[str, Any]]]:
    coerced: list[Any] = []
    errors: list[dict[str, Any]] = []
    for idx, val in enumerate(values, start=1):
        blank = val is None or (isinstance(val, float) and pd.isna(val)) or (isinstance(val, str) and val.strip() == "")
        if blank:
            if mapping.required:
                errors.append({"row": idx, "targetCol": mapping.target_col, "reason": "missing required value"})
            coerced.append(None)
            continue
        try:
            if mapping.target_type == "string":
                item: Any = format_string_cell(val)
            elif mapping.target_type == "decimal":
                dec = parse_decimal_value(val)
                item = quantize_decimal(dec, mapping.scale) if dec is not None else None
            elif mapping.target_type == "integer":
                dec = parse_decimal_value(val)
                if dec is None:
                    item = None
                elif dec != dec.to_integral_value():
                    raise ValueError(f"non-integer value: {val!r}")
                else:
                    item = int(dec)
            elif mapping.target_type == "date":
                item = parse_date_value(val, [mapping.date_format] if mapping.date_format else None)
            elif mapping.target_type == "boolean":
                if isinstance(val, bool):
                    item = val
                else:
                    lowered = str(val).strip().lower()
                    if lowered in ("true", "1", "yes", "是"):
                        item = True
                    elif lowered in ("false", "0", "no", "否"):
                        item = False
                    else:
                        raise ValueError(f"invalid boolean: {val!r}")
            else:
                item = val
        except ValueError as exc:
            errors.append({"row": idx, "targetCol": mapping.target_col, "reason": str(exc)})
            coerced.append(None)
            continue

        if item is None and mapping.required:
            errors.append({"row": idx, "targetCol": mapping.target_col, "reason": "missing required value after conversion"})
        if mapping.target_type in ("decimal", "integer") and item is not None:
            amount = Decimal(item)
            digits = "".join(map(str, amount.as_tuple().digits)).rstrip("0")
            if len(digits) > 15 or (
                amount and not -307 <= amount.adjusted() <= 307
            ):
                errors.append({"row": idx, "targetCol": mapping.target_col, "reason": "number exceeds Excel numeric precision or range"})

        if mapping.allowed_values is not None and str(item) not in mapping.allowed_values:
            errors.append({
                "row": idx,
                "targetCol": mapping.target_col,
                "reason": f"value {item!r} not in allowed_values",
            })
        if mapping.regex and not re.fullmatch(mapping.regex, str(item)):
            errors.append({
                "row": idx,
                "targetCol": mapping.target_col,
                "reason": f"value {item!r} does not match regex {mapping.regex}",
            })
        coerced.append(item)
    return coerced, errors


def _validate_with_pandera(region: TargetRegionSpec, df: pd.DataFrame) -> list[dict[str, Any]]:
    if df.empty:
        return []
    columns: dict[str, pa.Column] = {}
    for m in region.column_mappings:
        columns[m.target_col] = pa.Column(
            object,
            nullable=not m.required,
            required=True,
        )
    schema = pa.DataFrameSchema(columns, strict=False)
    try:
        schema.validate(df, lazy=True)
        return []
    except pa.errors.SchemaErrors as exc:
        out: list[dict[str, Any]] = []
        for rec in exc.failure_cases.head(30).to_dict(orient="records"):
            out.append({
                "sheet": region.sheet,
                "column": str(rec.get("column", "")),
                "check": str(rec.get("check", "")),
                "index": rec.get("index"),
                "failureCase": str(rec.get("failure_case", ""))[:120],
            })
        return out


def _row_check(name: str, expected: int | None, actual: int) -> dict[str, Any]:
    return {
        "kind": "rows", "name": name, "expectedRows": expected, "actualRows": actual,
        "status": "PASS" if expected == actual else "FAIL",
    }


def _expected_pipeline_rows(op: PipelineOp, tables: dict[str, pd.DataFrame]) -> tuple[int | None, str]:
    p = op.params
    if op.op == "union":
        return sum(len(tables[name]) for name in p["sources"]), op.output or p["sources"][0]
    if op.op == "join":
        left = p["left"]
        expected = op.expected_output_rows
        if expected is None and p.get("how", "left") == "left":
            expected = len(tables[left])
        return expected, op.output or left

    source = tables[op.source]
    output = op.output or op.source
    if op.op == "filter" or (op.op == "unpivot" and p.get("drop_blank_values")):
        return op.expected_output_rows if op.expected_output_rows is not None else len(source), output
    if op.op == "unpivot":
        return len(source) * len(p["value_vars"]), output
    if op.op in ("aggregate", "pivot"):
        keys = p["group_by"] if op.op == "aggregate" else p["index"]
        return len(source[keys].drop_duplicates()) if keys else int(not source.empty), output
    return len(source), output


def run_transform(spec: MappingSpec, file_paths: dict[str, Path]) -> TransformResult:
    tables: dict[str, pd.DataFrame] = {}
    ledgers: dict[str, SourceLedger] = {}
    warnings: list[dict[str, Any]] = []
    schema_errors: list[dict[str, Any]] = []
    row_checks: list[dict[str, Any]] = []
    summary_checks: list[dict[str, Any]] = []

    for src in spec.sources:
        if src.file_id not in file_paths:
            raise FileNotFoundError(f"source file_id not supplied: {src.file_id}")
        df, ledger = _load_source_table(src, file_paths[src.file_id])
        tables[src.alias] = df
        ledgers[src.alias] = ledger
        row_checks.append(_row_check(
            f"{src.alias} source row ledger",
            ledger.raw_rows - ledger.excluded_blank_rows - ledger.excluded_hidden_rows - len(ledger.excluded_summary_rows),
            ledger.valid_rows,
        ))
        for col, baseline in ledger.summary_baseline_sums.items():
            detail = ledger.valid_column_sums.get(col)
            summary_checks.append({
                "kind": "source_summary",
                "name": f"{src.alias}.{col} source summary",
                "status": "PASS" if detail is not None and Decimal(detail) == Decimal(baseline) else "FAIL",
                "sourceSum": detail,
                "targetSum": baseline,
                "reason": "source details must match original summary",
            })
        if ledger.excluded_hidden_rows > 0:
            warnings.append({
                "code": "HIDDEN_ROWS_EXCLUDED",
                "message": f"源表 {src.alias} 已按规则排除 {ledger.excluded_hidden_rows} 行隐藏数据。",
            })
        if ledger.excluded_summary_rows:
            warnings.append({
                "code": "SUMMARY_ROWS_EXCLUDED",
                "message": f"源表 {src.alias} 已剥离 {len(ledger.excluded_summary_rows)} 行小计/合计行（行号 {ledger.excluded_summary_rows[:5]}）用于防止重复汇总。",
            })

    original_sources = dict(tables)
    for index, op in enumerate(spec.pipeline, 1):
        expected, output = _expected_pipeline_rows(op, tables)
        _apply_pipeline_op(op, tables)
        row_checks.append(_row_check(f"{index}. {op.op} → {output}", expected, len(tables[output])))

    region_outputs: list[dict[str, Any]] = []
    total_output_cells = 0

    for region in spec.target.regions:
        if region.write_mode == "cell_map":
            cell_values: dict[str, Any] = {}
            for cm in region.cell_mappings:
                val: Any = cm.const_value
                if cm.from_table:
                    tdf = tables[cm.from_table]
                    if cm.agg == "count":
                        val = len(tdf)
                    elif cm.from_col:
                        col_vals = list(tdf[cm.from_col])
                        if cm.agg == "first":
                            val = col_vals[0] if col_vals else None
                        elif cm.agg == "sum":
                            val = sum((parse_decimal_value(v) or Decimal("0") for v in col_vals), Decimal("0"))
                        elif cm.agg == "min":
                            val = min((parse_decimal_value(v) for v in col_vals if parse_decimal_value(v) is not None), default=None)
                        elif cm.agg == "max":
                            val = max((parse_decimal_value(v) for v in col_vals if parse_decimal_value(v) is not None), default=None)
                mapping = ColumnMapping(target_col="A", from_col=cm.cell, target_type=cm.target_type, scale=cm.scale)
                coerced, errs = _coerce_column_values([val], mapping)
                schema_errors.extend({"sheet": region.sheet, **e, "cell": cm.cell} for e in errs)
                cell_values[cm.cell] = coerced[0]
            region_outputs.append({
                "region": region,
                "write_mode": "cell_map",
                "cell_values": cell_values,
                "row_count": 0,
            })
            continue

        assert region.source_table is not None
        if region.source_table not in tables:
            raise KeyError(f"target region source_table not found: {region.source_table}")
        src_df = tables[region.source_table]
        row_count = len(src_df)
        if row_count > MAX_OUTPUT_ROWS:
            raise ValueError(f"output rows {row_count} exceeds limit {MAX_OUTPUT_ROWS}")
        total_output_cells += row_count * len(region.column_mappings)
        if total_output_cells > MAX_OUTPUT_CELLS:
            raise ValueError(f"output cells {total_output_cells} exceeds limit {MAX_OUTPUT_CELLS}")

        out_cols: dict[str, list[Any]] = {}
        col_sums: dict[str, Decimal] = {}
        for m in region.column_mappings:
            if m.from_col is not None:
                if m.from_col not in src_df.columns:
                    raise KeyError(f"source column {m.from_col!r} not found in table {region.source_table!r}")
                raw_vals = list(src_df[m.from_col])
            else:
                raw_vals = [m.const_value] * row_count
            coerced, errs = _coerce_column_values(raw_vals, m)
            if errs:
                schema_errors.extend({"sheet": region.sheet, **e} for e in errs[:30])
            out_cols[m.target_col] = coerced
            if m.target_type in ("decimal", "integer"):
                col_sums[m.target_col] = sum(
                    (Decimal(str(v)) for v in coerced if v is not None),
                    Decimal("0"),
                )

        out_df = pd.DataFrame(out_cols, dtype=object)
        pa_errors = _validate_with_pandera(region, out_df)
        if pa_errors:
            schema_errors.extend(pa_errors)

        region_outputs.append({
            "region": region,
            "write_mode": region.write_mode,
            "dataframe": out_df,
            "row_count": row_count,
            "col_sums": col_sums,
        })
        row_checks.append(_row_check(f"{region.sheet}!{region.start_row} mapped rows", row_count, len(out_df)))

    # Unique key checks
    for uk in spec.checks.unique_keys:
        table_name = uk.get("table") or spec.sources[0].alias
        key_cols = uk.get("columns") or []
        if table_name in tables and key_cols:
            tdf = tables[table_name]
            dupes = int(tdf.duplicated(subset=key_cols).sum())
            if dupes > 0:
                schema_errors.append({
                    "check": "unique_key",
                    "table": table_name,
                    "columns": key_cols,
                    "reason": f"found {dupes} duplicate key rows",
                })
        else:
            schema_errors.append({"check": "unique_key", "table": table_name, "reason": "unknown table or missing key columns"})

    # Detect unmapped source columns as informational warning (prevents silent data drops).
    referenced_cols: set[str] = set()
    for op in spec.pipeline:
        for v in op.params.values():
            if isinstance(v, str):
                referenced_cols.add(v)
            elif isinstance(v, list):
                for item in v:
                    if isinstance(item, str):
                        referenced_cols.add(item)
    for region in spec.target.regions:
        for m in region.column_mappings:
            if m.from_col:
                referenced_cols.add(m.from_col)
    for alias, ledger in ledgers.items():
        unmapped = [c for c in ledger.columns if c not in referenced_cols]
        if unmapped:
            warnings.append({
                "code": "UNMAPPED_SOURCE_COLUMNS",
                "message": f"源表 {alias} 有 {len(unmapped)} 列未映射到目标模板：{', '.join(unmapped[:8])}"
                + ("…" if len(unmapped) > 8 else ""),
            })

    # Build preflight reconciliation summary for dry-run preview.
    preflight_checks = _evaluate_sum_reconciliations(spec, tables | original_sources, ledgers, region_outputs)
    checked_amounts = {(r.target_sheet, r.target_col) for r in spec.checks.sum_reconciliations}
    for ro in region_outputs:
        region = ro["region"]
        for m in region.column_mappings:
            if m.target_type == "decimal" and (region.sheet, m.target_col) not in checked_amounts:
                preflight_checks.append({
                    "kind": "sum", "name": f"{region.sheet}!{m.target_col}", "status": "FAIL",
                    "reason": "decimal output column requires a sum reconciliation rule",
                })
    preflight_checks.extend(summary_checks)
    preflight_checks.extend(row_checks)

    previews: list[dict[str, Any]] = []
    for ro in region_outputs:
        reg: TargetRegionSpec = ro["region"]
        if ro["write_mode"] == "cell_map":
            previews.append({
                "sheet": reg.sheet, "columns": ["目标单元格", "结果"],
                "rows": [[coord, format_string_cell(value) or ""] for coord, value in ro["cell_values"].items()],
                "totalOutputRows": len(ro["cell_values"]),
            })
            continue
        df_out: pd.DataFrame = ro["dataframe"]
        cols = [
            f"{m.target_col} ({m.target_header})" if m.target_header else m.target_col
            for m in reg.column_mappings
        ]
        preview_rows = [
            ["" if v is None else format_string_cell(v) or "" for v in row]
            for row in df_out.head(MAX_PREVIEW_ROWS).itertuples(index=False, name=None)
        ]
        previews.append({
            "sheet": reg.sheet,
            "columns": cols,
            "rows": preview_rows,
            "totalOutputRows": ro["row_count"],
        })
    preview = {**previews[0], "regions": previews}

    return TransformResult(
        tables=tables,
        ledgers=ledgers,
        region_outputs=region_outputs,
        warnings=warnings,
        schema_errors=schema_errors,
        preview=preview,
        preflight_checks=preflight_checks,
    )


def _evaluate_sum_reconciliations(
    spec: MappingSpec,
    tables: dict[str, pd.DataFrame],
    ledgers: dict[str, SourceLedger],
    region_outputs: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    for rule in spec.checks.sum_reconciliations:
        scale = Decimal(rule.scale_factor)
        tol = Decimal(rule.tolerance)
        src_sum = None
        if rule.source in tables and rule.source_col in tables[rule.source].columns:
            src_sum = Decimal("0")
            for v in tables[rule.source][rule.source_col]:
                dec = parse_decimal_value(v)
                if dec is not None:
                    src_sum += dec
        elif rule.source in ledgers and rule.source_col in ledgers[rule.source].valid_column_sums:
            src_sum = Decimal(ledgers[rule.source].valid_column_sums[rule.source_col])
        if src_sum is None or not scale.is_finite() or not tol.is_finite() or tol < 0:
            results.append({
                "kind": "sum",
                "name": rule.name or f"{rule.source}.{rule.source_col} -> {rule.target_sheet}!{rule.target_col}",
                "status": "FAIL",
                "reason": "source column not found or reconciliation has invalid scale or tolerance",
            })
            continue
        expected_target = src_sum * scale

        region_sums = [
            ro["col_sums"][rule.target_col] for ro in region_outputs
            if ro["write_mode"] != "cell_map" and ro["region"].sheet == rule.target_sheet and rule.target_col in ro["col_sums"]
        ]
        target_sum = sum(region_sums, Decimal("0")) if region_sums else None

        if target_sum is None:
            results.append({
                "kind": "sum",
                "name": rule.name or f"{rule.source}.{rule.source_col} -> {rule.target_sheet}!{rule.target_col}",
                "status": "FAIL",
                "reason": "target sheet or numeric column not found",
                "sourceSum": format(src_sum, "f"),
                "expectedTargetSum": format(expected_target, "f"),
            })
            continue

        delta = abs(expected_target - target_sum)
        passed = delta <= tol
        entry: dict[str, Any] = {
            "kind": "sum",
            "name": rule.name or f"{rule.source}.{rule.source_col} -> {rule.target_sheet}!{rule.target_col}",
            "status": "PASS" if passed else "FAIL",
            "sourceSum": format(src_sum, "f"),
            "scaleFactor": rule.scale_factor,
            "expectedTargetSum": format(expected_target, "f"),
            "targetSum": format(target_sum, "f"),
            "delta": format(delta, "f"),
            "tolerance": rule.tolerance,
        }
        # Cross-check against source's own stripped summary row baseline when available.
        if rule.source in ledgers and rule.source_col in ledgers[rule.source].summary_baseline_sums:
            baseline = Decimal(ledgers[rule.source].summary_baseline_sums[rule.source_col])
            entry["sourceOriginalSummaryBaseline"] = format(baseline, "f")
            entry["sourceMatchesOriginalSummary"] = abs(src_sum - baseline) <= tol
            if not entry["sourceMatchesOriginalSummary"]:
                entry.update(status="FAIL", reason="source details do not match original summary")
        results.append(entry)
    return results
