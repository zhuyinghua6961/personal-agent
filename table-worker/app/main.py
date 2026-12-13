import os
from pathlib import Path

import uvicorn

from .timeouts import TIMEOUTS


def main():
    socket = os.environ["TABLE_WORKER_SOCKET"]
    Path(socket).unlink(missing_ok=True)
    uvicorn.run(
        "app.server:app",
        uds=socket,
        timeout_keep_alive=TIMEOUTS["HTTP_IDLE_TIMEOUT_SECONDS"],
        timeout_graceful_shutdown=TIMEOUTS["SERVICE_CONTROL_TIMEOUT_SECONDS"],
    )


if __name__ == "__main__":
    main()
