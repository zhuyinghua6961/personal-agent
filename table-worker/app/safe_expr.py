from __future__ import annotations

import ast
import datetime as dt
import re
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any


class UnsafeExpressionError(ValueError):
    """Raised when a derive expression violates the AST safety whitelist."""


_ALLOWED_BINOPS = (ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod)
_ALLOWED_UNARYOPS = (ast.UAdd, ast.USub, ast.Not)
_ALLOWED_BOOLOPS = (ast.And, ast.Or)
_ALLOWED_CMPOPS = (ast.Eq, ast.NotEq, ast.Lt, ast.LtE, ast.Gt, ast.GtE, ast.In, ast.NotIn)


def _to_decimal(val: Any) -> Decimal:
    if isinstance(val, Decimal):
        return val
    if val is None or val == "":
        return Decimal("0")
    if isinstance(val, bool):
        raise ValueError("cannot coerce bool to Decimal")
    if isinstance(val, (int, float)):
        return Decimal(str(val))
    text = str(val).strip()
    if text == "":
        return Decimal("0")
    try:
        return Decimal(text)
    except InvalidOperation as exc:
        raise ValueError(f"invalid decimal value: {val!r}") from exc


def _round_half_up(value: Any, digits: Any = 2) -> Decimal:
    dec = _to_decimal(value)
    places = int(_to_decimal(digits))
    if places < 0 or places > 12:
        raise ValueError("round_half_up digits must be between 0 and 12")
    quantum = Decimal("1") if places == 0 else Decimal("1." + "0" * places)
    return dec.quantize(quantum, rounding=ROUND_HALF_UP)


def _fn_abs(value: Any) -> Decimal:
    return abs(_to_decimal(value))


def _fn_min(*values: Any) -> Any:
    items = [v for v in values if v is not None]
    if not items:
        return None
    if all(isinstance(v, (int, float, Decimal)) and not isinstance(v, bool) for v in items):
        return min(_to_decimal(v) for v in items)
    return min(items)


def _fn_max(*values: Any) -> Any:
    items = [v for v in values if v is not None]
    if not items:
        return None
    if all(isinstance(v, (int, float, Decimal)) and not isinstance(v, bool) for v in items):
        return max(_to_decimal(v) for v in items)
    return max(items)


def _fn_if_else(cond: Any, when_true: Any, when_false: Any) -> Any:
    return when_true if bool(cond) else when_false


def _fn_coalesce(*values: Any) -> Any:
    for v in values:
        if v is not None and v != "":
            return v
    return None


def _fn_concat(*values: Any) -> str:
    return "".join("" if v is None else str(v) for v in values)


def _fn_strip(value: Any) -> str:
    return "" if value is None else str(value).strip()


def _fn_lower(value: Any) -> str:
    return "" if value is None else str(value).lower()


def _fn_upper(value: Any) -> str:
    return "" if value is None else str(value).upper()


def _fn_replace(value: Any, old: Any, new: Any) -> str:
    return "" if value is None else str(value).replace(str(old), str(new))


def _fn_substr(value: Any, start: Any, length: Any = None) -> str:
    text = "" if value is None else str(value)
    idx = int(_to_decimal(start))
    if length is None:
        return text[idx:]
    count = int(_to_decimal(length))
    return text[idx : idx + max(0, count)]


def _fn_regex_extract(value: Any, pattern: Any, group: Any = 0) -> str | None:
    if value is None:
        return None
    pat = str(pattern)
    if len(pat) > 256:
        raise ValueError("regex pattern too long")
    match = re.search(pat, str(value))
    if not match:
        return None
    return match.group(int(_to_decimal(group)))


def _fn_date_format(value: Any, fmt: Any = "%Y-%m-%d") -> str | None:
    if value is None or value == "":
        return None
    if isinstance(value, dt.datetime):
        return value.strftime(str(fmt))
    if isinstance(value, dt.date):
        return value.strftime(str(fmt))
    parsed = dt.date.fromisoformat(str(value).strip()[:10])
    return parsed.strftime(str(fmt))


def _fn_decimal(value: Any) -> Decimal:
    return _to_decimal(value)


def _fn_str(value: Any) -> str:
    return "" if value is None else str(value)


SAFE_FUNCTIONS: dict[str, Any] = {
    "round_half_up": _round_half_up,
    "abs": _fn_abs,
    "min": _fn_min,
    "max": _fn_max,
    "if_else": _fn_if_else,
    "coalesce": _fn_coalesce,
    "concat": _fn_concat,
    "strip": _fn_strip,
    "lower": _fn_lower,
    "upper": _fn_upper,
    "replace": _fn_replace,
    "substr": _fn_substr,
    "regex_extract": _fn_regex_extract,
    "date_format": _fn_date_format,
    "decimal": _fn_decimal,
    "str": _fn_str,
}


def compile_safe_expression(expr: str) -> ast.Expression:
    if not expr or len(expr) > 1024:
        raise UnsafeExpressionError("expression must be 1..1024 characters")
    try:
        tree = ast.parse(expr, mode="eval")
    except SyntaxError as exc:
        raise UnsafeExpressionError(f"invalid expression syntax: {exc.msg}") from exc
    _validate_node(tree.body)
    return tree


def _validate_node(node: ast.AST) -> None:
    if isinstance(node, ast.Constant):
        if not isinstance(node.value, (int, float, str, bool, type(None))):
            raise UnsafeExpressionError("unsupported constant type")
        return
    if isinstance(node, ast.Name):
        if node.id.startswith("__"):
            raise UnsafeExpressionError(f"forbidden identifier: {node.id}")
        return
    if isinstance(node, ast.Subscript):
        # Allow col["列名"] syntax for non-ASCII / Chinese column names.
        if not isinstance(node.value, ast.Name) or node.value.id != "col":
            raise UnsafeExpressionError("subscript is only allowed as col['column_name']")
        if not isinstance(node.slice, ast.Constant) or not isinstance(node.slice.value, str):
            raise UnsafeExpressionError("col[...] key must be a string literal")
        return
    if isinstance(node, ast.BinOp):
        if not isinstance(node.op, _ALLOWED_BINOPS):
            raise UnsafeExpressionError(f"forbidden binary operator: {type(node.op).__name__}")
        _validate_node(node.left)
        _validate_node(node.right)
        return
    if isinstance(node, ast.UnaryOp):
        if not isinstance(node.op, _ALLOWED_UNARYOPS):
            raise UnsafeExpressionError(f"forbidden unary operator: {type(node.op).__name__}")
        _validate_node(node.operand)
        return
    if isinstance(node, ast.BoolOp):
        if not isinstance(node.op, _ALLOWED_BOOLOPS):
            raise UnsafeExpressionError("forbidden boolean operator")
        for v in node.values:
            _validate_node(v)
        return
    if isinstance(node, ast.Compare):
        _validate_node(node.left)
        for op in node.ops:
            if not isinstance(op, _ALLOWED_CMPOPS):
                raise UnsafeExpressionError(f"forbidden comparison operator: {type(op).__name__}")
        for comp in node.comparators:
            _validate_node(comp)
        return
    if isinstance(node, ast.IfExp):
        _validate_node(node.test)
        _validate_node(node.body)
        _validate_node(node.orelse)
        return
    if isinstance(node, (ast.List, ast.Tuple)):
        for elt in node.elts:
            _validate_node(elt)
        return
    if isinstance(node, ast.Call):
        if not isinstance(node.func, ast.Name) or node.func.id not in SAFE_FUNCTIONS:
            raise UnsafeExpressionError("only whitelisted helper functions may be called")
        if node.keywords:
            raise UnsafeExpressionError("keyword arguments are not allowed in expressions")
        for arg in node.args:
            _validate_node(arg)
        return
    raise UnsafeExpressionError(f"forbidden expression construct: {type(node).__name__}")


def eval_safe_expression(tree: ast.Expression, row: dict[str, Any]) -> Any:
    return _eval_node(tree.body, row)


def _eval_node(node: ast.AST, row: dict[str, Any]) -> Any:
    if isinstance(node, ast.Constant):
        if isinstance(node.value, float):
            return Decimal(str(node.value))
        if isinstance(node.value, int) and not isinstance(node.value, bool):
            return Decimal(node.value)
        return node.value
    if isinstance(node, ast.Name):
        if node.id == "None":
            return None
        if node.id not in row:
            raise KeyError(f"column not found in row: {node.id}")
        return row[node.id]
    if isinstance(node, ast.Subscript):
        key = node.slice.value  # type: ignore[union-attr]
        if key not in row:
            raise KeyError(f"column not found in row: {key}")
        return row[key]
    if isinstance(node, ast.UnaryOp):
        val = _eval_node(node.operand, row)
        if isinstance(node.op, ast.Not):
            return not bool(val)
        dec = _to_decimal(val)
        return dec if isinstance(node.op, ast.UAdd) else -dec
    if isinstance(node, ast.BinOp):
        left = _eval_node(node.left, row)
        right = _eval_node(node.right, row)
        if isinstance(node.op, ast.Add) and (isinstance(left, str) or isinstance(right, str)):
            return ("" if left is None else str(left)) + ("" if right is None else str(right))
        ld = _to_decimal(left)
        rd = _to_decimal(right)
        if isinstance(node.op, ast.Add):
            return ld + rd
        if isinstance(node.op, ast.Sub):
            return ld - rd
        if isinstance(node.op, ast.Mult):
            return ld * rd
        if isinstance(node.op, ast.Div):
            if rd == 0:
                raise ZeroDivisionError("division by zero in derive expression")
            return ld / rd
        if isinstance(node.op, ast.FloorDiv):
            if rd == 0:
                raise ZeroDivisionError("division by zero in derive expression")
            return ld // rd
        if isinstance(node.op, ast.Mod):
            if rd == 0:
                raise ZeroDivisionError("modulo by zero in derive expression")
            return ld % rd
    if isinstance(node, ast.BoolOp):
        if isinstance(node.op, ast.And):
            result: Any = True
            for v in node.values:
                result = _eval_node(v, row)
                if not bool(result):
                    return False
            return bool(result)
        for v in node.values:
            if bool(_eval_node(v, row)):
                return True
        return False
    if isinstance(node, ast.Compare):
        left = _eval_node(node.left, row)
        for op, comp in zip(node.ops, node.comparators):
            right = _eval_node(comp, row)
            if not _compare(op, left, right):
                return False
            left = right
        return True
    if isinstance(node, ast.IfExp):
        return _eval_node(node.body, row) if bool(_eval_node(node.test, row)) else _eval_node(node.orelse, row)
    if isinstance(node, (ast.List, ast.Tuple)):
        return [_eval_node(e, row) for e in node.elts]
    if isinstance(node, ast.Call):
        fn = SAFE_FUNCTIONS[node.func.id]  # type: ignore[union-attr]
        args = [_eval_node(a, row) for a in node.args]
        return fn(*args)
    raise UnsafeExpressionError(f"cannot evaluate node: {type(node).__name__}")


def _compare(op: ast.cmpop, left: Any, right: Any) -> bool:
    if isinstance(op, ast.In):
        return left in right if right is not None else False
    if isinstance(op, ast.NotIn):
        return left not in right if right is not None else True
    if isinstance(left, (int, float, Decimal)) and isinstance(right, (int, float, Decimal)):
        if not isinstance(left, bool) and not isinstance(right, bool):
            left, right = _to_decimal(left), _to_decimal(right)
    if isinstance(op, ast.Eq):
        return left == right
    if isinstance(op, ast.NotEq):
        return left != right
    if left is None or right is None:
        return False
    if isinstance(op, ast.Lt):
        return left < right
    if isinstance(op, ast.LtE):
        return left <= right
    if isinstance(op, ast.Gt):
        return left > right
    if isinstance(op, ast.GtE):
        return left >= right
    raise UnsafeExpressionError(f"unsupported cmpop: {type(op).__name__}")
