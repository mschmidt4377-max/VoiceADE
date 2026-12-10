import argparse
import os
import sys
import threading

import uvicorn

from .server import create_app


def exit_when_stdin_closes() -> None:
    """The parent holds our stdin open. When it dies, even without cleanup, stdin hits EOF and we exit."""

    def watch() -> None:
        while sys.stdin.buffer.read(4096):
            pass
        os._exit(0)

    threading.Thread(target=watch, name="parent-watch", daemon=True).start()


def main() -> None:
    parser = argparse.ArgumentParser(prog="speech_worker")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--voice", default="af_heart")
    parser.add_argument("--exit-with-stdin", action="store_true", help="exit when the parent process closes stdin")
    args = parser.parse_args()
    if args.exit_with_stdin:
        exit_when_stdin_closes()
    uvicorn.run(create_app(default_voice=args.voice), host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
