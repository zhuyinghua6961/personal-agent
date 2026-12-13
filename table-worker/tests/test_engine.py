from __future__ import annotations

import datetime as dt
import time
from decimal import Decimal
from pathlib import Path

import openpyxl
import pytest
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.workbook.defined_name import DefinedName

from app.inspector import inspect_file
from app.safe_expr import UnsafeExpressionError, compile_safe_expression, eval_safe_expression
from app.spec import MappingSpec
from app.transformer import run_transform
from app.verifier import find_soffice, verify_and_audit
from app.writer import shift_formula_for_row_expansion, write_output_workbook


def _make_merged_header_source(path: Path) -> Path:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "销售明细"
    ws["A1"] = "2026年Q1区域销售明细（单位：元）"
    ws.merge_cells("A1:F1")

    # Multi-row merged header: Row 2 & Row 3
    ws["A2"] = "订单号"
    ws.merge_cells("A2:A3")
    ws["B2"] = "身份证号"
    ws.merge_cells("B2:B3")
    ws["C2"] = "区域"
    ws.merge_cells("C2:C3")
    ws["D2"] = "2026 Q1"
    ws.merge_cells("D2:E2")
    ws["D3"] = "1月金额"
    ws["E3"] = "2月金额"
    ws["F2"] = "日期"
    ws.merge_cells("F2:F3")

    rows = [
        ("00123", "110105199001011234", "华东", "1,000.10", "(200.00)", "2026/01/15"),
        ("00124", "310101199202025678", "华北", "0.20", "300.00", "2026-02-01"),
        ("小计", "", "华东小计", "1000.10", "-200.00", ""),
        ("00125", "440301199503039999", "华东", "500.00", "100.00", "2026-02-18"),
        ("00999", "440301199503030000", "隐藏测试", "9999.00", "9999.00", "2026-02-19"),
        ("合计", "", "", "1500.30", "200.00", ""),
    ]
    for r_offset, row in enumerate(rows, start=4):
        for c_idx, val in enumerate(row, start=1):
            cell = ws.cell(row=r_offset, column=c_idx, value=val)
            if c_idx in (1, 2):
                cell.number_format = "@"
    # Hide row 8 ("00999")
    ws.row_dimensions[8].hidden = True
    wb.save(path)
    return path


def _make_target_template(path: Path) -> Path:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "申报表"
    ws["A1"] = "月度汇总申报模板"
    ws.merge_cells("A1:G1")
    ws["A2"] = "税率"
    ws["B2"] = 0.06

    headers = ["订单编码", "证件号", "区域", "月份", "不含税金额", "税额(公式)", "价税合计(公式)"]
    for c_idx, h in enumerate(headers, start=1):
        c = ws.cell(row=4, column=c_idx, value=h)
        c.font = Font(name="Calibri", bold=True)

    # Row 5: styled template row with per-row formulas in F and G
    thin = Side(style="thin", color="CCCCCC")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    fill = PatternFill(start_color="F5F7FA", end_color="F5F7FA", fill_type="solid")
    for c_idx in range(1, 8):
        c = ws.cell(row=5, column=c_idx)
        c.border = border
        c.fill = fill
        c.alignment = Alignment(horizontal="right" if c_idx >= 5 else "left")
        if c_idx >= 5:
            c.number_format = "#,##0.00"
    ws["F5"] = "=ROUND(E5*$B$2,2)"
    ws["G5"] = "=E5+F5"

    # Row 6: merged footer label + SUM formulas
    ws["A6"] = "总计"
    ws.merge_cells("A6:D6")
    ws["E6"] = "=SUM(E5:E5)"
    ws["F6"] = "=SUM(F5:F5)"
    ws["G6"] = "=SUM(G5:G5)"

    # Row 7: secondary formula referencing row 6
    ws["A7"] = "校验值"
    ws["E7"] = "=E6*1"

    # Cross-sheet summary referencing 申报表!E6
    ws_sum = wb.create_sheet("封面汇总")
    ws_sum["A1"] = "不含税总额"
    ws_sum["B1"] = "='申报表'!E6"

    wb.save(path)
    return path


def test_safe_expr_blocks_malicious_code():
    for bad in [
        "__import__('os').system('id')",
        "open('/etc/passwd').read()",
        "(lambda x: x)(1)",
        "a.__class__.__mro__",
        "eval('1+1')",
    ]:
        with pytest.raises(UnsafeExpressionError):
            compile_safe_expression(bad)

    tree = compile_safe_expression("round_half_up(col['金额'] * 0.06, 2)")
    assert eval_safe_expression(tree, {"金额": Decimal("100.10")}) == Decimal("6.01")


def test_inspector_extracts_merged_headers_hidden_subtotals_and_formulas(tmp_path: Path):
    src = _make_merged_header_source(tmp_path / "src.xlsx")
    tpl = _make_target_template(tmp_path / "tpl.xlsx")

    src_info = inspect_file("src1", "src.xlsx", src, "xlsx")
    sheet = src_info["sheets"][0]
    assert sheet["detectedHeaderRows"] == [2, 3]
    assert sheet["detectedDataStartRow"] == 4
    header_names = [h["name"] for h in sheet["headers"]]
    assert header_names == ["订单号", "身份证号", "区域", "2026 Q1 > 1月金额", "2026 Q1 > 2月金额", "日期"]
    assert sheet["hiddenRowCount"] == 1
    assert 6 in sheet["candidateSummaryRows"]
    assert 9 in sheet["candidateSummaryRows"]
    assert any("元" in h for h in sheet["unitHints"])
    assert len(src_info["structuralFingerprint"]) == 64

    tpl_info = inspect_file("tpl1", "tpl.xlsx", tpl, "xlsx")
    tpl_sheet = tpl_info["sheets"][0]
    assert "F" in tpl_sheet["formulaColumns"]
    assert "G" in tpl_sheet["formulaColumns"]
    assert any(r["row"] == 6 for r in tpl_sheet["footerFormulaRows"])


def test_formula_shifter_expands_sum_and_shifts_footer_and_cross_sheet():
    assert shift_formula_for_row_expansion("=SUM(E5:E5)", "申报表", "申报表", 5, 5) == "=SUM(E5:E10)"
    assert shift_formula_for_row_expansion("=E6*1", "申报表", "申报表", 5, 5) == "=E11*1"
    assert shift_formula_for_row_expansion("='申报表'!E6", "申报表", "封面汇总", 5, 5) == "='申报表'!E11"
    assert shift_formula_for_row_expansion("='其他表'!E6", "申报表", "封面汇总", 5, 5) == "='其他表'!E6"


def test_end_to_end_unpivot_decimal_leading_zeros_merges_and_reconciliation(tmp_path: Path):
    src = _make_merged_header_source(tmp_path / "src.xlsx")
    tpl = _make_target_template(tmp_path / "tpl.xlsx")

    spec = MappingSpec.model_validate({
        "spec_version": "1.0",
        "sources": [{
            "alias": "sales",
            "file_id": "src1",
            "kind": "xlsx",
            "sheet": "销售明细",
            "header_rows": [2, 3],
            "data_start_row": 4,
            "exclude_summary_rows": True,
            "use_summary_as_baseline": True,
            "hidden_rows_policy": "exclude",
            "string_columns": ["订单号", "身份证号"],
        }],
        "pipeline": [
            {
                "op": "clean_number",
                "source": "sales",
                "output": "sales_clean",
                "params": {"columns": ["2026 Q1 > 1月金额", "2026 Q1 > 2月金额"], "parentheses_negative": True},
            },
            {
                "op": "unpivot",
                "source": "sales_clean",
                "output": "sales_long",
                "params": {
                    "id_vars": ["订单号", "身份证号", "区域"],
                    "value_vars": ["2026 Q1 > 1月金额", "2026 Q1 > 2月金额"],
                    "var_name": "月份",
                    "value_name": "金额",
                },
            },
            {
                "op": "derive",
                "source": "sales_long",
                "output": "sales_final",
                "params": {"target": "月份简称", "expr": "replace(月份, '2026 Q1 > ', '')"},
            },
        ],
        "target": {
            "template_file_id": "tpl1",
            "regions": [{
                "sheet": "申报表",
                "write_mode": "expand_rows",
                "source_table": "sales_final",
                "template_style_row": 5,
                "start_row": 5,
                "preserve_formula_columns": ["F", "G"],
                "column_mappings": [
                    {"target_col": "A", "target_header": "订单编码", "from_col": "订单号", "required": True, "target_type": "string"},
                    {"target_col": "B", "target_header": "证件号", "from_col": "身份证号", "required": True, "target_type": "string"},
                    {"target_col": "C", "target_header": "区域", "from_col": "区域", "required": True, "target_type": "string"},
                    {"target_col": "D", "target_header": "月份", "from_col": "月份简称", "required": True, "target_type": "string"},
                    {"target_col": "E", "target_header": "不含税金额", "from_col": "金额", "required": True, "target_type": "decimal", "scale": 2},
                ],
            }],
        },
        "checks": {
            "row_count_conservation": True,
            "zero_formula_errors": True,
            "sum_reconciliations": [{
                "name": "总金额守恒",
                "source": "sales_final",
                "source_col": "金额",
                "target_sheet": "申报表",
                "target_col": "E",
                "tolerance": "0.00",
                "target_total_cell": "E6",
            }],
        },
    })

    transform = run_transform(spec, {"src1": src, "tpl1": tpl})
    assert transform.schema_errors == []
    assert transform.ledgers["sales"].valid_rows == 3  # 6 raw - 2 summaries - 1 hidden
    assert transform.ledgers["sales"].excluded_hidden_rows == 1
    assert transform.ledgers["sales"].excluded_summary_rows == [6, 9]
    # 1000.10 + 0.20 + 500.00 = 1500.30; -200.00 + 300.00 + 100.00 = 200.00; total = 1700.30
    assert transform.preflight_checks[0]["status"] == "PASS"
    assert transform.preflight_checks[0]["targetSum"] == "1700.30"

    out_path = tmp_path / "out.xlsx"
    meta = write_output_workbook(tpl, out_path, transform)
    assert meta["regions"][0]["rowsWritten"] == 6
    assert meta["regions"][0]["insertedRows"] == 5

    # Inspect written workbook formulas, styles, merges, leading zeros, 18-digit IDs.
    wb = openpyxl.load_workbook(out_path, data_only=False)
    ws = wb["申报表"]
    assert ws["A5"].value == "00123"
    assert ws["A5"].number_format == "@"
    assert ws["B5"].value == "110105199001011234"
    assert ws["B5"].number_format == "@"
    # Row 10 is last data row (5 + 6 - 1); formulas translated cleanly
    assert ws["F5"].value == "=ROUND(E5*$B$2,2)"
    assert ws["F10"].value == "=ROUND(E10*$B$2,2)"
    assert ws["G10"].value == "=E10+F10"
    # Footer shifted from row 6 -> row 11, SUM expanded E5:E5 -> E5:E10
    assert ws["A11"].value == "总计"
    assert ws["E11"].value == "=SUM(E5:E10)"
    assert ws["F11"].value == "=SUM(F5:F10)"
    assert ws["G11"].value == "=SUM(G5:G10)"
    assert ws["E12"].value == "=E11*1"
    assert "A11:D11" in {str(r) for r in ws.merged_cells.ranges}
    assert "A6:D6" not in {str(r) for r in ws.merged_cells.ranges}
    # Cross-sheet formula shifted from E6 -> E11
    assert wb["封面汇总"]["B1"].value == "='申报表'!E11"
    wb.close()

    final_path, audit = verify_and_audit(
        spec=spec,
        written_path=out_path,
        work_dir=tmp_path,
        transform=transform,
        write_meta=meta,
    )
    assert audit["status"] == "PASS"
    assert final_path.exists()


def test_join_excel_and_csv_and_gate_blocks_reconciliation_mismatch(tmp_path: Path):
    # Source 1: Excel orders
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Orders"
    ws.append(["order_id", "amount"])
    ws.append(["0001", "100.10"])
    ws.append(["0002", "200.20"])
    src_xlsx = tmp_path / "orders.xlsx"
    wb.save(src_xlsx)

    # Source 2: CSV customer lookup (UTF-8 with leading-zero key)
    src_csv = tmp_path / "customers.csv"
    src_csv.write_text("order_id,customer\n0001,华东客户A\n0002,华北客户B\n", encoding="utf-8")

    # Template
    twb = openpyxl.Workbook()
    tws = twb.active
    tws.title = "Out"
    tws.append(["单号", "客户", "金额"])
    tws.append(["", "", 0])
    tpl = tmp_path / "tpl_join.xlsx"
    twb.save(tpl)

    spec = MappingSpec.model_validate({
        "sources": [
            {"alias": "orders", "file_id": "f1", "kind": "xlsx", "sheet": "Orders", "string_columns": ["order_id"]},
            {"alias": "cust", "file_id": "f2", "kind": "csv", "string_columns": ["order_id"]},
        ],
        "pipeline": [
            {"op": "clean_number", "source": "orders", "params": {"column": "amount"}},
            {"op": "join", "output": "joined", "params": {"left": "orders", "right": "cust", "left_on": "order_id", "right_on": "order_id", "how": "left"}},
        ],
        "target": {
            "template_file_id": "tpl",
            "regions": [{
                "sheet": "Out",
                "write_mode": "expand_rows",
                "source_table": "joined",
                "start_row": 2,
                "template_style_row": 2,
                "column_mappings": [
                    {"target_col": "A", "from_col": "order_id", "required": True, "target_type": "string"},
                    {"target_col": "B", "from_col": "customer", "required": True, "target_type": "string"},
                    {"target_col": "C", "from_col": "amount", "required": True, "target_type": "decimal", "scale": 2},
                ],
            }],
        },
        "checks": {
            "sum_reconciliations": [{
                "source": "orders",
                "source_col": "amount",
                "target_sheet": "Out",
                "target_col": "C",
                "scale_factor": "10",  # Intentionally mismatched scale to test L3 FAIL gate
                "tolerance": "0.00",
            }],
        },
    })
    res = run_transform(spec, {"f1": src_xlsx, "f2": src_csv, "tpl": tpl})
    assert res.schema_errors == []
    assert res.tables["joined"]["customer"].tolist() == ["华东客户A", "华北客户B"]
    assert res.preflight_checks[0]["status"] == "FAIL"


def test_large_table_20k_rows_performance(tmp_path: Path):
    src_csv = tmp_path / "large.csv"
    lines = ["id,dept,amount"] + [f"{i:06d},D{i % 10},{(i % 100) + 0.25:.2f}" for i in range(1, 20_001)]
    src_csv.write_text("\n".join(lines), encoding="utf-8")

    twb = openpyxl.Workbook()
    tws = twb.active
    tws.title = "Data"
    tws.append(["ID", "Dept", "Amount"])
    tws.append(["", "", 0])
    tpl = tmp_path / "tpl_large.xlsx"
    twb.save(tpl)

    spec = MappingSpec.model_validate({
        "sources": [{"alias": "big", "file_id": "f1", "kind": "csv", "string_columns": ["id"]}],
        "pipeline": [{"op": "clean_number", "source": "big", "params": {"column": "amount"}}],
        "target": {
            "template_file_id": "tpl",
            "regions": [{
                "sheet": "Data",
                "write_mode": "expand_rows",
                "source_table": "big",
                "start_row": 2,
                "template_style_row": 2,
                "column_mappings": [
                    {"target_col": "A", "from_col": "id", "required": True, "target_type": "string"},
                    {"target_col": "B", "from_col": "dept", "required": True, "target_type": "string"},
                    {"target_col": "C", "from_col": "amount", "required": True, "target_type": "decimal", "scale": 2},
                ],
            }],
        },
        "checks": {
            "sum_reconciliations": [{
                "source": "big",
                "source_col": "amount",
                "target_sheet": "Data",
                "target_col": "C",
                "tolerance": "0.00",
            }],
        },
    })
    t0 = time.monotonic()
    res = run_transform(spec, {"f1": src_csv, "tpl": tpl})
    out = tmp_path / "large_out.xlsx"
    meta = write_output_workbook(tpl, out, res)
    elapsed = time.monotonic() - t0
    assert meta["regions"][0]["rowsWritten"] == 20_000
    assert res.preflight_checks[0]["status"] == "PASS"
    assert elapsed < 25.0


@pytest.mark.libreoffice
def test_libreoffice_recalculation_and_formula_error_gate(tmp_path: Path):
    if find_soffice() is None:
        pytest.skip("soffice not installed in current host environment")
    src = _make_merged_header_source(tmp_path / "src.xlsx")
    tpl = _make_target_template(tmp_path / "tpl.xlsx")

    spec = MappingSpec.model_validate({
        "sources": [{
            "alias": "sales",
            "file_id": "src1",
            "kind": "xlsx",
            "sheet": "销售明细",
            "header_rows": [2, 3],
            "data_start_row": 4,
            "string_columns": ["订单号", "身份证号"],
        }],
        "pipeline": [
            {"op": "clean_number", "source": "sales", "params": {"columns": ["2026 Q1 > 1月金额"]}},
        ],
        "target": {
            "template_file_id": "tpl1",
            "regions": [{
                "sheet": "申报表",
                "write_mode": "expand_rows",
                "source_table": "sales",
                "template_style_row": 5,
                "start_row": 5,
                "preserve_formula_columns": ["F", "G"],
                "column_mappings": [
                    {"target_col": "A", "from_col": "订单号", "required": True, "target_type": "string"},
                    {"target_col": "B", "from_col": "身份证号", "required": True, "target_type": "string"},
                    {"target_col": "C", "from_col": "区域", "required": True, "target_type": "string"},
                    {"target_col": "D", "const_value": "1月", "required": True, "target_type": "string"},
                    {"target_col": "E", "from_col": "2026 Q1 > 1月金额", "required": True, "target_type": "decimal", "scale": 2},
                ],
            }],
        },
        "checks": {
            "sum_reconciliations": [{
                "source": "sales",
                "source_col": "2026 Q1 > 1月金额",
                "target_sheet": "申报表",
                "target_col": "E",
                "tolerance": "0.00",
                "target_total_cell": "E6",
            }],
        },
    })
    res = run_transform(spec, {"src1": src, "tpl1": tpl})
    out = tmp_path / "lo_out.xlsx"
    meta = write_output_workbook(tpl, out, res)
    final_path, audit = verify_and_audit(spec, out, tmp_path, res, meta)
    assert audit["status"] == "PASS"
    assert audit["gates"]["L2_formulas"]["engine"] == "libreoffice-calc"
    assert audit["gates"]["L2_formulas"]["newErrorCount"] == 0
    assert audit["gates"]["L3_reconciliation"]["checks"][0]["recalculatedTotalValue"] == "1500.3"
    wb_v = openpyxl.load_workbook(final_path, data_only=True)
    assert wb_v["封面汇总"]["B1"].value == pytest.approx(1500.30)
    wb_v.close()


def _small_conversion(tmp_path: Path, csv_text: str):
    source = tmp_path / "input.csv"
    source.write_text(csv_text, encoding="utf-8")
    template = tmp_path / "template.xlsx"
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.append(["Note", "Amount", "Count", "Flag"])
    sheet.append(["sample", 0])
    sheet["E1"] = "=SUM(B2:B2)"
    sheet["F1"] = "=B3"
    sheet["G1"] = "=SUM(OrderAmounts)"
    book.defined_names.add(DefinedName("OrderAmounts", attr_text="'Sheet'!$B$2:$B$2"))
    sheet["B3"] = "=SUM(B2:B2)"
    sheet["A4"] = "footer"
    sheet.row_dimensions[4].height = 30
    sheet.merge_cells("A4:D4")
    book.save(template)
    book.close()
    draft = {
        "sources": [{"alias": "src", "file_id": "src", "kind": "csv"}],
        "target": {"template_file_id": "tpl", "regions": [{
            "sheet": "Sheet", "start_row": 2, "source_table": "src",
            "column_mappings": [
                {"target_col": "A", "from_col": "Note", "required": True},
                {"target_col": "B", "from_col": "Amount", "target_type": "decimal", "scale": 2, "required": True},
                {"target_col": "C", "from_col": "Count", "target_type": "integer", "required": True},
                {"target_col": "D", "from_col": "Flag", "target_type": "boolean", "required": True},
            ],
        }]},
        "checks": {"sum_reconciliations": [
            {"source": "src", "source_col": "Amount", "target_sheet": "Sheet", "target_col": "B", "target_total_cell": "B3"},
        ]},
    }
    return draft, {"src": source, "tpl": template}


def test_source_summary_and_unapproved_filter_fail_preflight(tmp_path: Path):
    draft, files = _small_conversion(tmp_path, "Note,Amount,Count,Flag\na,10,1,true\nb,20,2,false\nTotal,99,,\n")
    draft["pipeline"] = [{"op": "filter", "source": "src", "params": {"column": "Note", "value": "a"}}]
    result = run_transform(MappingSpec.model_validate(draft), files)
    assert any(c["kind"] == "rows" and c["status"] == "FAIL" for c in result.preflight_checks)
    assert any(c["kind"] == "source_summary" and c["status"] == "FAIL" for c in result.preflight_checks)


def test_amount_precision_and_missing_reconciliation_fail_preflight(tmp_path: Path):
    draft, files = _small_conversion(tmp_path, "Note,Amount,Count,Flag\na,123456789012345.67,1,true\n")
    draft["checks"]["sum_reconciliations"] = []
    result = run_transform(MappingSpec.model_validate(draft), files)
    assert any("Excel numeric precision" in err.get("reason", "") for err in result.schema_errors)
    assert any(c["status"] == "FAIL" and c["kind"] == "sum" for c in result.preflight_checks)


def test_expansion_rejects_ambiguous_single_cell_named_range(tmp_path: Path):
    draft, files = _small_conversion(tmp_path, "Note,Amount,Count,Flag\na,10,1,true\nb,20,2,false\n")
    book = openpyxl.load_workbook(files["tpl"])
    book.defined_names["OrderAmounts"].attr_text = "'Sheet'!$B$2"
    book.save(files["tpl"])
    book.close()
    result = run_transform(MappingSpec.model_validate(draft), files)
    with pytest.raises(ValueError, match="cannot expand named single-cell reference OrderAmounts"):
        write_output_workbook(files["tpl"], tmp_path / "raw.xlsx", result)


@pytest.mark.libreoffice
def test_verified_workbook_preserves_values_formulas_and_styles(tmp_path: Path):
    if find_soffice() is None:
        pytest.skip("soffice required")
    draft, files = _small_conversion(tmp_path, 'Note,Amount,Count,Flag\n"first\nsecond",10.50,1,true\n=ordinary text,20.50,2,false\n')
    draft["target"]["regions"].append({
        "sheet": "Sheet", "write_mode": "cell_map",
        "cell_mappings": [{"cell": "A6", "from_table": "src", "agg": "count", "target_type": "integer"}],
    })
    spec = MappingSpec.model_validate(draft)
    result = run_transform(spec, files)
    assert result.schema_errors == []
    assert len(result.preview["regions"]) == 2
    raw = tmp_path / "raw.xlsx"
    meta = write_output_workbook(files["tpl"], raw, result)
    final, audit = verify_and_audit(spec, raw, tmp_path, result, meta)
    assert audit["status"] == "PASS", audit
    assert all(gate["status"] == "PASS" for gate in audit["gates"].values())
    formulas = openpyxl.load_workbook(final)
    assert formulas.active["A3"].data_type == "s"
    assert formulas.active["E1"].value == "=SUM(B2:B3)"
    assert formulas.active["F1"].value == "=B4"
    assert formulas.defined_names["OrderAmounts"].attr_text == "'Sheet'!$B$2:$B$3"
    assert formulas.active.row_dimensions[5].height == 30
    assert "A5:D5" in formulas.active.merged_cells
    formulas.close()
    values = openpyxl.load_workbook(final, data_only=True)
    assert values.active["A2"].value == "first\nsecond"
    assert values.active["A3"].value == "=ordinary text"
    assert values.active["D2"].value is True
    assert values.active["A7"].value == 2
    assert values.active["E1"].value == values.active["F1"].value == values.active["G1"].value == 31
    values.close()

    invalid = openpyxl.load_workbook(raw)
    invalid.active["E1"] = "=1/0"
    invalid.save(raw)
    invalid.close()
    _, audit = verify_and_audit(spec, raw, tmp_path, result, meta)
    assert audit["status"] == "FAIL"
    assert audit["gates"]["L2_formulas"]["newErrorCount"] == 1


@pytest.mark.libreoffice
def test_readback_detects_tampered_amount_and_missing_total(tmp_path: Path):
    if find_soffice() is None:
        pytest.skip("soffice required")
    draft, files = _small_conversion(tmp_path, "Note,Amount,Count,Flag\na,10.50,1,true\n")
    draft["checks"]["sum_reconciliations"][0]["target_total_cell"] = "H9"
    spec = MappingSpec.model_validate(draft)
    result = run_transform(spec, files)
    raw = tmp_path / "raw.xlsx"
    meta = write_output_workbook(files["tpl"], raw, result)
    modified = openpyxl.load_workbook(raw)
    modified.active["B2"] = 15
    modified.save(raw)
    modified.close()
    _, audit = verify_and_audit(spec, raw, tmp_path, result, meta)
    assert audit["status"] == "FAIL"
    assert audit["gates"]["L4_written_values"]["regions"][0]["mismatchCells"] == ["B2"]
    check = audit["gates"]["L3_reconciliation"]["checks"][0]
    assert check["status"] == "FAIL"
    assert "missing" in check["reason"]


def test_overwrite_range_clears_only_mapped_samples(tmp_path: Path):
    draft, files = _small_conversion(tmp_path, "Note,Amount,Count,Flag\na,10,1,true\n")
    draft["target"]["regions"][0].update(write_mode="overwrite_range", end_row=4)
    workbook = openpyxl.Workbook()
    for row in range(2, 5):
        workbook.active.cell(row, 1, f"sample {row}")
        workbook.active.cell(row, 5, f"label {row}")
    workbook.save(files["tpl"])
    workbook.close()
    result = run_transform(MappingSpec.model_validate(draft), files)
    raw = tmp_path / "raw.xlsx"
    write_output_workbook(files["tpl"], raw, result)
    workbook = openpyxl.load_workbook(raw)
    assert [workbook.active[f"A{row}"].value for row in range(2, 5)] == ["a", None, None]
    assert workbook.active["E4"].value == "label 4"
    workbook.close()


def test_excel_source_requires_formula_cache_and_preserves_visible_id(tmp_path: Path):
    draft, files = _small_conversion(tmp_path, "Note,Amount,Count,Flag\n")
    source = tmp_path / "source.xlsx"
    workbook = openpyxl.Workbook()
    sheet = workbook.active
    sheet.append(["Note", "Amount", "Count", "Flag"])
    sheet.append([123, 10, 1, True])
    sheet["A2"].number_format = "00000"
    sheet.append(["North Subtotal", 10])
    sheet.append([234, 20, 2, False])
    sheet["A4"].number_format = "00000"
    sheet.append(["Total", "=99"])
    workbook.save(source)
    files["src"] = source
    draft["sources"][0].update(kind="xlsx", string_columns=["Note"])
    spec = MappingSpec.model_validate(draft)
    with pytest.raises(ValueError, match="missing formula value at Sheet!B5"):
        run_transform(spec, files)
    sheet.delete_rows(5)
    workbook.save(source)
    workbook.close()
    result = run_transform(spec, files)
    assert result.preview["rows"][0][0] == "00123"
    assert result.preview["rows"][1][0] == "00234"
    assert all(check["status"] == "PASS" for check in result.preflight_checks)


def test_timeout_configuration_and_inherited_deadline():
    import time

    from app.timeouts import job_deadline, load_timeouts

    assert load_timeouts({})["TABLE_WORKER_JOB_TIMEOUT_SECONDS"] == 600
    assert load_timeouts({"TABLE_WORKER_JOB_TIMEOUT_SECONDS": "700"})["TABLE_WORKER_JOB_TIMEOUT_SECONDS"] == 700
    with pytest.raises(ValueError, match="TABLE_WORKER_JOB_TIMEOUT_SECONDS"):
        load_timeouts({"TABLE_WORKER_JOB_TIMEOUT_SECONDS": "0"})
    now = time.monotonic()
    assert now < job_deadline(str(time.time_ns() // 1_000_000 + 100)) < now + 0.2
