from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, WithJsonSchema, model_validator

# Pydantic versions differ on whether an unrestricted dict emits this flag.
# Make the schema explicit so the Runtime snapshot is reproducible.
OpenParameters = Annotated[dict[str, Any], WithJsonSchema({"type": "object", "additionalProperties": True})]

MAX_SOURCES = 24
MAX_OUTPUT_ROWS = 100_000
MAX_OUTPUT_CELLS = 2_000_000
MAX_PREVIEW_ROWS = 10
EXCEL_ERROR_TOKENS = frozenset({
    "#REF!",
    "#DIV/0!",
    "#VALUE!",
    "#NAME?",
    "#N/A",
    "#NUM!",
    "#NULL!",
    "#CALC!",
    "#SPILL!",
})


class SourceSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    alias: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_]{0,31}$")
    file_id: str = Field(min_length=1, max_length=128)
    kind: Literal["xlsx", "xls", "csv"]
    sheet: str | None = Field(default=None, max_length=128)
    header_rows: list[int] = Field(default_factory=lambda: [1], min_length=1, max_length=6)
    data_start_row: int = Field(default=2, ge=1, le=1_048_576)
    data_end_row: int | None = Field(default=None, ge=1, le=1_048_576)
    exclude_summary_rows: bool = True
    use_summary_as_baseline: bool = True
    summary_keywords: list[str] = Field(
        default_factory=lambda: ["合计", "小计", "总计", "汇总", "total", "subtotal", "grand total"]
    )
    hidden_rows_policy: Literal["exclude", "include"] = "exclude"
    string_columns: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_rows(self) -> "SourceSpec":
        if any(r < 1 or r > 1_048_576 for r in self.header_rows):
            raise ValueError("header_rows must be 1-based Excel row numbers")
        if self.header_rows != sorted(set(self.header_rows)):
            raise ValueError("header_rows must be strictly ascending and unique")
        if self.data_start_row <= self.header_rows[-1]:
            raise ValueError("data_start_row must be greater than the last header row")
        if self.data_end_row is not None and self.data_end_row < self.data_start_row:
            raise ValueError("data_end_row must be >= data_start_row")
        if self.kind in ("xlsx", "xls") and self.sheet is not None and self.sheet.strip() == "":
            raise ValueError("sheet cannot be empty string")
        return self


class PipelineOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal[
        "clean_number",
        "parse_date",
        "filter",
        "rename",
        "unpivot",
        "pivot",
        "join",
        "union",
        "lookup",
        "derive",
        "aggregate",
        "sort",
    ]
    source: str | None = Field(default=None, pattern=r"^[a-zA-Z][a-zA-Z0-9_]{0,31}$")
    output: str | None = Field(default=None, pattern=r"^[a-zA-Z][a-zA-Z0-9_]{0,31}$")
    expected_output_rows: int | None = Field(default=None, ge=0, le=MAX_OUTPUT_ROWS)
    params: OpenParameters = Field(default_factory=dict)


class ColumnMapping(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_col: str = Field(pattern=r"^[A-Z]{1,3}$")
    target_header: str | None = Field(default=None, max_length=128)
    from_col: str | None = Field(default=None, max_length=256)
    const_value: str | int | float | bool | None = None
    required: bool = False
    target_type: Literal["string", "decimal", "integer", "date", "boolean"] = "string"
    scale: int | None = Field(default=None, ge=0, le=12)
    date_format: str | None = Field(default=None, max_length=64)
    allowed_values: list[str] | None = None
    regex: str | None = Field(default=None, max_length=256)

    @model_validator(mode="after")
    def validate_source_binding(self) -> "ColumnMapping":
        if self.from_col is None and self.const_value is None:
            raise ValueError("column mapping must set either from_col or const_value")
        return self


class CellMapping(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cell: str = Field(pattern=r"^[A-Z]{1,3}[1-9][0-9]{0,6}$")
    const_value: str | int | float | bool | None = None
    from_table: str | None = Field(default=None, pattern=r"^[a-zA-Z][a-zA-Z0-9_]{0,31}$")
    from_col: str | None = Field(default=None, max_length=256)
    agg: Literal["first", "sum", "count", "min", "max"] = "first"
    target_type: Literal["string", "decimal", "integer", "date", "boolean"] = "string"
    scale: int | None = Field(default=None, ge=0, le=12)

    @model_validator(mode="after")
    def validate_source_binding(self) -> "CellMapping":
        if self.from_table is None:
            if self.const_value is None or self.from_col is not None:
                raise ValueError("cell mapping requires const_value or a source table")
        elif self.const_value is not None or (self.agg != "count" and not self.from_col):
            raise ValueError("cell mapping with a source requires from_col unless counting rows")
        return self


class TargetRegionSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sheet: str = Field(min_length=1, max_length=128)
    write_mode: Literal["expand_rows", "overwrite_range", "cell_map"] = "expand_rows"
    source_table: str | None = Field(default=None, pattern=r"^[a-zA-Z][a-zA-Z0-9_]{0,31}$")
    template_style_row: int | None = Field(default=None, ge=1, le=1_048_576)
    start_row: int | None = Field(default=None, ge=1, le=1_048_576)
    end_row: int | None = Field(default=None, ge=1, le=1_048_576)
    preserve_formula_columns: list[str] = Field(default_factory=list)
    column_mappings: list[ColumnMapping] = Field(default_factory=list)
    cell_mappings: list[CellMapping] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_region(self) -> "TargetRegionSpec":
        for col in self.preserve_formula_columns:
            if not col or len(col) > 3 or not col.isalpha() or not col.isupper():
                raise ValueError(f"invalid formula column letter: {col}")
        if self.write_mode == "cell_map":
            if not self.cell_mappings:
                raise ValueError("cell_map region requires non-empty cell_mappings")
            if len({m.cell for m in self.cell_mappings}) != len(self.cell_mappings):
                raise ValueError("duplicate cell_map targets")
            return self
        if not self.source_table:
            raise ValueError(f"{self.write_mode} region requires source_table")
        if not self.column_mappings:
            raise ValueError(f"{self.write_mode} region requires column_mappings")
        if self.start_row is None:
            raise ValueError(f"{self.write_mode} region requires start_row")
        if self.write_mode == "expand_rows" and self.template_style_row is None:
            self.template_style_row = self.start_row
        if self.write_mode == "expand_rows" and self.template_style_row != self.start_row:
            raise ValueError("expand_rows requires template_style_row to match start_row")
        if self.write_mode == "overwrite_range" and (self.end_row is None or self.end_row < self.start_row):
            raise ValueError("overwrite_range requires end_row >= start_row")
        seen_cols: set[str] = set()
        preserved = set(self.preserve_formula_columns)
        for mapping in self.column_mappings:
            if mapping.target_col in seen_cols:
                raise ValueError(f"duplicate target_col: {mapping.target_col}")
            if mapping.target_col in preserved:
                raise ValueError(
                    f"target_col {mapping.target_col} conflicts with preserve_formula_columns"
                )
            seen_cols.add(mapping.target_col)
        return self


class SumReconciliationRule(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, max_length=128)
    source: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_]{0,31}$")
    source_col: str = Field(min_length=1, max_length=256)
    target_sheet: str = Field(min_length=1, max_length=128)
    target_col: str = Field(pattern=r"^[A-Z]{1,3}$")
    scale_factor: str = Field(default="1", max_length=32)
    tolerance: str = Field(default="0.00", max_length=32)
    target_total_cell: str | None = Field(
        default=None, pattern=r"^[A-Z]{1,3}[1-9][0-9]{0,6}$"
    )


class ChecksSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    row_count_conservation: Literal[True] = True
    zero_formula_errors: Literal[True] = True
    unique_keys: list[OpenParameters] = Field(default_factory=list)
    sum_reconciliations: list[SumReconciliationRule] = Field(default_factory=list)


class TargetSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    template_file_id: str = Field(min_length=1, max_length=128)
    regions: list[TargetRegionSpec] = Field(min_length=1, max_length=16)


class MappingSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    spec_version: Literal["1.0"] = "1.0"
    sources: list[SourceSpec] = Field(min_length=1, max_length=MAX_SOURCES)
    pipeline: list[PipelineOp] = Field(default_factory=list, max_length=64)
    target: TargetSpec
    checks: ChecksSpec = Field(default_factory=ChecksSpec)

    @model_validator(mode="after")
    def validate_aliases(self) -> "MappingSpec":
        aliases: set[str] = set()
        for src in self.sources:
            if src.alias in aliases:
                raise ValueError(f"duplicate source alias: {src.alias}")
            aliases.add(src.alias)
        return self
