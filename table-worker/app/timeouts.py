import os
import re
import time
from pathlib import Path

_DEFAULTS = Path(__file__).resolve().parents[2] / "backend-go/internal/timeouts/defaults.env"
_MAX_SECONDS = 2_147_483
DEADLINE_HEADER = "X-Internal-Deadline-Ms"


def load_timeouts(env=os.environ) -> dict[str, int]:
    values = {}
    for line in _DEFAULTS.read_text().splitlines():
        if line.startswith("#"):
            continue
        match = re.fullmatch(r"([A-Z_]+)=\$\{\1-([0-9]+)\}", line)
        if match is None:
            raise ValueError(f"invalid shared timeout default: {line}")
        key, fallback = match.groups()
        value = env.get(key, fallback)
        if re.fullmatch(r"[0-9]+", value):
            significant = value.lstrip("0")
            if 0 < len(significant) <= len(str(_MAX_SECONDS)) and int(significant) <= _MAX_SECONDS:
                values[key] = int(significant)
                continue
        raise ValueError(f"{key} must be an integer from 1 to {_MAX_SECONDS} seconds")
    return values


TIMEOUTS = load_timeouts()


def job_deadline(header: str | None) -> float:
    remaining = TIMEOUTS["TABLE_WORKER_JOB_TIMEOUT_SECONDS"]
    if header is not None:
        if re.fullmatch(r"[0-9]{1,16}", header) is None or int(header) == 0:
            raise ValueError(f"invalid {DEADLINE_HEADER}")
        remaining = min(remaining, (int(header) - time.time_ns() // 1_000_000) / 1000)
    return time.monotonic() + remaining
