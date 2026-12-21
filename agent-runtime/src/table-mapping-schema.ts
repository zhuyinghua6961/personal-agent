// Generated from table-worker/app/spec.py MappingSpec.model_json_schema().
// Regenerate with: python3 table-worker/scripts/export_mapping_schema.py
export const tableMappingSpecJSONSchema: Record<string, unknown> = {
  "$defs": {
    "CellMapping": {
      "additionalProperties": false,
      "properties": {
        "agg": {
          "default": "first",
          "enum": [
            "first",
            "sum",
            "count",
            "min",
            "max"
          ],
          "title": "Agg",
          "type": "string"
        },
        "cell": {
          "pattern": "^[A-Z]{1,3}[1-9][0-9]{0,6}$",
          "title": "Cell",
          "type": "string"
        },
        "const_value": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "integer"
            },
            {
              "type": "number"
            },
            {
              "type": "boolean"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Const Value"
        },
        "from_col": {
          "anyOf": [
            {
              "maxLength": 256,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "From Col"
        },
        "from_table": {
          "anyOf": [
            {
              "pattern": "^[a-zA-Z][a-zA-Z0-9_]{0,31}$",
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "From Table"
        },
        "scale": {
          "anyOf": [
            {
              "maximum": 12,
              "minimum": 0,
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Scale"
        },
        "target_type": {
          "default": "string",
          "enum": [
            "string",
            "decimal",
            "integer",
            "date",
            "boolean"
          ],
          "title": "Target Type",
          "type": "string"
        }
      },
      "required": [
        "cell"
      ],
      "title": "CellMapping",
      "type": "object"
    },
    "ChecksSpec": {
      "additionalProperties": false,
      "properties": {
        "row_count_conservation": {
          "const": true,
          "default": true,
          "title": "Row Count Conservation",
          "type": "boolean"
        },
        "sum_reconciliations": {
          "items": {
            "$ref": "#/$defs/SumReconciliationRule"
          },
          "title": "Sum Reconciliations",
          "type": "array"
        },
        "unique_keys": {
          "items": {
            "additionalProperties": true,
            "type": "object"
          },
          "title": "Unique Keys",
          "type": "array"
        },
        "zero_formula_errors": {
          "const": true,
          "default": true,
          "title": "Zero Formula Errors",
          "type": "boolean"
        }
      },
      "title": "ChecksSpec",
      "type": "object"
    },
    "ColumnMapping": {
      "additionalProperties": false,
      "properties": {
        "allowed_values": {
          "anyOf": [
            {
              "items": {
                "type": "string"
              },
              "type": "array"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Allowed Values"
        },
        "const_value": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "integer"
            },
            {
              "type": "number"
            },
            {
              "type": "boolean"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Const Value"
        },
        "date_format": {
          "anyOf": [
            {
              "maxLength": 64,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Date Format"
        },
        "from_col": {
          "anyOf": [
            {
              "maxLength": 256,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "From Col"
        },
        "regex": {
          "anyOf": [
            {
              "maxLength": 256,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Regex"
        },
        "required": {
          "default": false,
          "title": "Required",
          "type": "boolean"
        },
        "scale": {
          "anyOf": [
            {
              "maximum": 12,
              "minimum": 0,
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Scale"
        },
        "target_col": {
          "pattern": "^[A-Z]{1,3}$",
          "title": "Target Col",
          "type": "string"
        },
        "target_header": {
          "anyOf": [
            {
              "maxLength": 128,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Target Header"
        },
        "target_type": {
          "default": "string",
          "enum": [
            "string",
            "decimal",
            "integer",
            "date",
            "boolean"
          ],
          "title": "Target Type",
          "type": "string"
        }
      },
      "required": [
        "target_col"
      ],
      "title": "ColumnMapping",
      "type": "object"
    },
    "PipelineOp": {
      "additionalProperties": false,
      "properties": {
        "expected_output_rows": {
          "anyOf": [
            {
              "maximum": 100000,
              "minimum": 0,
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Expected Output Rows"
        },
        "op": {
          "enum": [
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
            "sort"
          ],
          "title": "Op",
          "type": "string"
        },
        "output": {
          "anyOf": [
            {
              "pattern": "^[a-zA-Z][a-zA-Z0-9_]{0,31}$",
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Output"
        },
        "params": {
          "additionalProperties": true,
          "title": "Params",
          "type": "object"
        },
        "source": {
          "anyOf": [
            {
              "pattern": "^[a-zA-Z][a-zA-Z0-9_]{0,31}$",
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Source"
        }
      },
      "required": [
        "op"
      ],
      "title": "PipelineOp",
      "type": "object"
    },
    "SourceSpec": {
      "additionalProperties": false,
      "properties": {
        "alias": {
          "pattern": "^[a-zA-Z][a-zA-Z0-9_]{0,31}$",
          "title": "Alias",
          "type": "string"
        },
        "data_end_row": {
          "anyOf": [
            {
              "maximum": 1048576,
              "minimum": 1,
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Data End Row"
        },
        "data_start_row": {
          "default": 2,
          "maximum": 1048576,
          "minimum": 1,
          "title": "Data Start Row",
          "type": "integer"
        },
        "exclude_summary_rows": {
          "default": true,
          "title": "Exclude Summary Rows",
          "type": "boolean"
        },
        "file_id": {
          "maxLength": 128,
          "minLength": 1,
          "title": "File Id",
          "type": "string"
        },
        "header_rows": {
          "items": {
            "type": "integer"
          },
          "maxItems": 6,
          "minItems": 1,
          "title": "Header Rows",
          "type": "array"
        },
        "hidden_rows_policy": {
          "default": "exclude",
          "enum": [
            "exclude",
            "include"
          ],
          "title": "Hidden Rows Policy",
          "type": "string"
        },
        "kind": {
          "enum": [
            "xlsx",
            "xls",
            "csv"
          ],
          "title": "Kind",
          "type": "string"
        },
        "sheet": {
          "anyOf": [
            {
              "maxLength": 128,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Sheet"
        },
        "string_columns": {
          "items": {
            "type": "string"
          },
          "title": "String Columns",
          "type": "array"
        },
        "summary_keywords": {
          "items": {
            "type": "string"
          },
          "title": "Summary Keywords",
          "type": "array"
        },
        "use_summary_as_baseline": {
          "default": true,
          "title": "Use Summary As Baseline",
          "type": "boolean"
        }
      },
      "required": [
        "alias",
        "file_id",
        "kind"
      ],
      "title": "SourceSpec",
      "type": "object"
    },
    "SumReconciliationRule": {
      "additionalProperties": false,
      "properties": {
        "name": {
          "anyOf": [
            {
              "maxLength": 128,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Name"
        },
        "scale_factor": {
          "default": "1",
          "maxLength": 32,
          "title": "Scale Factor",
          "type": "string"
        },
        "source": {
          "pattern": "^[a-zA-Z][a-zA-Z0-9_]{0,31}$",
          "title": "Source",
          "type": "string"
        },
        "source_col": {
          "maxLength": 256,
          "minLength": 1,
          "title": "Source Col",
          "type": "string"
        },
        "target_col": {
          "pattern": "^[A-Z]{1,3}$",
          "title": "Target Col",
          "type": "string"
        },
        "target_sheet": {
          "maxLength": 128,
          "minLength": 1,
          "title": "Target Sheet",
          "type": "string"
        },
        "target_total_cell": {
          "anyOf": [
            {
              "pattern": "^[A-Z]{1,3}[1-9][0-9]{0,6}$",
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Target Total Cell"
        },
        "tolerance": {
          "default": "0.00",
          "maxLength": 32,
          "title": "Tolerance",
          "type": "string"
        }
      },
      "required": [
        "source",
        "source_col",
        "target_sheet",
        "target_col"
      ],
      "title": "SumReconciliationRule",
      "type": "object"
    },
    "TargetRegionSpec": {
      "additionalProperties": false,
      "properties": {
        "cell_mappings": {
          "items": {
            "$ref": "#/$defs/CellMapping"
          },
          "title": "Cell Mappings",
          "type": "array"
        },
        "column_mappings": {
          "items": {
            "$ref": "#/$defs/ColumnMapping"
          },
          "title": "Column Mappings",
          "type": "array"
        },
        "end_row": {
          "anyOf": [
            {
              "maximum": 1048576,
              "minimum": 1,
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "End Row"
        },
        "preserve_formula_columns": {
          "items": {
            "type": "string"
          },
          "title": "Preserve Formula Columns",
          "type": "array"
        },
        "sheet": {
          "maxLength": 128,
          "minLength": 1,
          "title": "Sheet",
          "type": "string"
        },
        "source_table": {
          "anyOf": [
            {
              "pattern": "^[a-zA-Z][a-zA-Z0-9_]{0,31}$",
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Source Table"
        },
        "start_row": {
          "anyOf": [
            {
              "maximum": 1048576,
              "minimum": 1,
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Start Row"
        },
        "template_style_row": {
          "anyOf": [
            {
              "maximum": 1048576,
              "minimum": 1,
              "type": "integer"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Template Style Row"
        },
        "write_mode": {
          "default": "expand_rows",
          "enum": [
            "expand_rows",
            "overwrite_range",
            "cell_map"
          ],
          "title": "Write Mode",
          "type": "string"
        }
      },
      "required": [
        "sheet"
      ],
      "title": "TargetRegionSpec",
      "type": "object"
    },
    "TargetSpec": {
      "additionalProperties": false,
      "properties": {
        "regions": {
          "items": {
            "$ref": "#/$defs/TargetRegionSpec"
          },
          "maxItems": 16,
          "minItems": 1,
          "title": "Regions",
          "type": "array"
        },
        "template_file_id": {
          "maxLength": 128,
          "minLength": 1,
          "title": "Template File Id",
          "type": "string"
        }
      },
      "required": [
        "template_file_id",
        "regions"
      ],
      "title": "TargetSpec",
      "type": "object"
    }
  },
  "additionalProperties": false,
  "properties": {
    "checks": {
      "$ref": "#/$defs/ChecksSpec"
    },
    "pipeline": {
      "items": {
        "$ref": "#/$defs/PipelineOp"
      },
      "maxItems": 64,
      "title": "Pipeline",
      "type": "array"
    },
    "sources": {
      "items": {
        "$ref": "#/$defs/SourceSpec"
      },
      "maxItems": 24,
      "minItems": 1,
      "title": "Sources",
      "type": "array"
    },
    "spec_version": {
      "const": "1.0",
      "default": "1.0",
      "title": "Spec Version",
      "type": "string"
    },
    "target": {
      "$ref": "#/$defs/TargetSpec"
    }
  },
  "required": [
    "sources",
    "target"
  ],
  "title": "MappingSpec",
  "type": "object"
};
