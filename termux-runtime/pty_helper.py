#!/usr/bin/env python3
"""
Interactive PTY bridge helper for Antigravity Android Studio terminal.

Communicates over stdin/stdout using newline-delimited JSON so terminal raw
input bytes and out-of-band resize/control messages never collide.

Protocol (stdin -> helper):
  {"type": "input", "data": "<utf8 string>"}
  {"type": "resize", "cols": 80, "rows": 24}
  {"type": "close"}

Protocol (helper -> stdout):
  {"type": "ready", "pid": 1234, "shell": "/bin/zsh", "cwd": "/path"}
  {"type": "output", "data": "<utf8 string>"}
  {"type": "exit", "code": 0}
"""

from __future__ import annotations

import argparse
import codecs
import errno
import fcntl
import json
import os
import pty
import select
import shutil
import signal
import struct
import sys
import termios
import time


def resolve_shell(requested: str | None) -> str:
    """Resolve an executable interactive shell path."""
    candidates: list[str] = []
    if requested:
        candidates.append(requested)
    env_shell = os.environ.get("SHELL")
    if env_shell:
        candidates.append(env_shell)
    candidates.extend([
        "/data/data/com.termux/files/usr/bin/zsh",
        "/data/data/com.termux/files/usr/bin/bash",
        "/bin/zsh",
        "/bin/bash",
        "/bin/sh",
    ])
    for candidate in candidates:
        if not candidate:
            continue
        if os.path.isabs(candidate):
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                return candidate
        else:
            found = shutil.which(candidate)
            if found:
                return found
    return "/bin/sh"


def resolve_cwd(requested: str | None) -> str:
    """Resolve a safe existing working directory."""
    candidates = [
        requested,
        os.environ.get("HOME"),
        "/data/data/com.termux/files/home",
        os.getcwd(),
        "/",
    ]
    for path in candidates:
        if path and os.path.isdir(path):
            return os.path.realpath(path)
    return "/"


def set_winsize(fd: int, rows: int, cols: int) -> None:
    """Apply terminal dimensions via TIOCSWINSZ."""
    safe_rows = max(4, min(200, int(rows)))
    safe_cols = max(10, min(500, int(cols)))
    winsize = struct.pack("HHHH", safe_rows, safe_cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)


def write_all(fd: int, data: bytes) -> bool:
    """Write all bytes to a file descriptor, handling short writes and EINTR."""
    view = memoryview(data)
    written = 0
    while written < len(data):
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                return False
            written += n
        except InterruptedError:
            continue
        except BlockingIOError:
            select.select([], [fd], [], 0.05)
        except OSError as exc:
            if exc.errno in (errno.EPIPE, errno.EBADF, errno.EIO):
                return False
            raise
    return True


def emit_event(payload: dict) -> bool:
    """Write one JSON line to stdout and flush immediately."""
    encoded = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
    return write_all(sys.stdout.fileno(), encoded)


def terminate_child(pid: int) -> None:
    """Best-effort graceful termination of the child process group."""
    for sig in (signal.SIGHUP, signal.SIGTERM):
        try:
            os.killpg(pid, sig)
        except ProcessLookupError:
            return
        except OSError:
            try:
                os.kill(pid, sig)
            except OSError:
                return


def main() -> int:
    parser = argparse.ArgumentParser(description="Interactive PTY JSON helper")
    parser.add_argument("--cwd", default=None, help="Working directory for shell")
    parser.add_argument("--cols", type=int, default=80, help="Initial columns")
    parser.add_argument("--rows", type=int, default=24, help="Initial rows")
    parser.add_argument("--shell", default=None, help="Explicit shell executable")
    args = parser.parse_args()

    shell = resolve_shell(args.shell)
    cwd = resolve_cwd(args.cwd)
    cols = max(10, min(500, args.cols))
    rows = max(4, min(200, args.rows))

    master_fd, slave_fd = pty.openpty()
    try:
        set_winsize(slave_fd, rows, cols)
    except OSError:
        pass

    pid = os.fork()
    if pid == 0:
        # Child process: attach to new session and controlling PTY.
        try:
            os.close(master_fd)
            os.setsid()
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)

            os.chdir(cwd)
            os.environ["SHELL"] = shell
            os.environ.setdefault("TERM", "xterm-256color")
            os.environ.setdefault("COLORTERM", "truecolor")
            os.environ.setdefault("LANG", "en_US.UTF-8")

            os.execvp(shell, [shell, "-i"])
        except Exception as exc:  # pragma: no cover - child exec error path
            sys.stderr.write(f"pty_helper exec failed: {exc}\n")
            os._exit(127)

    os.close(slave_fd)

    stop_requested = False

    def handle_signal(_signum: int, _frame: object) -> None:
        nonlocal stop_requested
        stop_requested = True
        terminate_child(pid)

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    emit_event({"type": "ready", "pid": pid, "shell": shell, "cwd": cwd})

    stdin_fd = sys.stdin.fileno()
    stdin_open = True
    stdin_buf = b""
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")

    try:
        while not stop_requested:
            watch_fds = [master_fd]
            if stdin_open:
                watch_fds.append(stdin_fd)
            try:
                readable, _, _ = select.select(watch_fds, [], [], 0.25)
            except InterruptedError:
                continue

            if master_fd in readable:
                try:
                    chunk = os.read(master_fd, 4096)
                except OSError as exc:
                    if exc.errno in (errno.EIO, errno.EBADF):
                        break
                    if exc.errno == errno.EAGAIN:
                        chunk = b""
                    else:
                        break

                if not chunk:
                    break

                text = decoder.decode(chunk, final=False)
                if text and not emit_event({"type": "output", "data": text}):
                    stop_requested = True
                    terminate_child(pid)
                    break

            if stdin_open and stdin_fd in readable:
                try:
                    in_chunk = os.read(stdin_fd, 4096)
                except OSError:
                    in_chunk = b""

                if not in_chunk:
                    stdin_open = False
                    stop_requested = True
                    terminate_child(pid)
                    break

                stdin_buf += in_chunk
                while b"\n" in stdin_buf:
                    raw_line, stdin_buf = stdin_buf.split(b"\n", 1)
                    line = raw_line.decode("utf-8", errors="replace").strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except json.JSONDecodeError:
                        continue

                    msg_type = msg.get("type")
                    if msg_type == "input":
                        data = msg.get("data")
                        if isinstance(data, str) and data:
                            write_all(master_fd, data.encode("utf-8"))
                    elif msg_type == "resize":
                        new_cols = msg.get("cols", cols)
                        new_rows = msg.get("rows", rows)
                        try:
                            set_winsize(master_fd, new_rows, new_cols)
                            try:
                                os.killpg(pid, signal.SIGWINCH)
                            except OSError:
                                pass
                        except (OSError, TypeError, ValueError):
                            pass
                    elif msg_type == "close":
                        stop_requested = True
                        terminate_child(pid)
                        break

        tail = decoder.decode(b"", final=True)
        if tail:
            emit_event({"type": "output", "data": tail})
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass

    exit_code = 0
    deadline = time.monotonic() + 1.5
    sent_kill = False
    while True:
        try:
            waited_pid, status = os.waitpid(pid, os.WNOHANG)
            if waited_pid == pid:
                exit_code = os.waitstatus_to_exitcode(status)
                break
            if time.monotonic() >= deadline and not sent_kill:
                sent_kill = True
                try:
                    os.killpg(pid, signal.SIGKILL)
                except OSError:
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except OSError:
                        pass
            time.sleep(0.02)
        except ChildProcessError:
            exit_code = 0
            break

    emit_event({"type": "exit", "code": exit_code})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
