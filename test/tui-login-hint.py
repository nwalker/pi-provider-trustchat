#!/usr/bin/env python3
"""Exercise the first-run hint in a real Pi TUI using an isolated agent directory."""

import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
from pathlib import Path

PI, EXTENSION = sys.argv[1:]
HINT = b"TrustChat: run /login trustchat to connect."


def environment(directory, key=None):
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(directory),
        "PI_CODING_AGENT_DIR": str(directory),
        "PI_OFFLINE": "1",
        "NO_COLOR": "1",
        "TERM": "xterm-256color",
    }
    if key is not None:
        env["TRUSTCHAT_API_KEY"] = key
    return env


def setup(base, name, stored=False):
    directory = base / name
    directory.mkdir()
    providers = {"bootstrap": {
        "baseUrl": "http://127.0.0.1:9/v1",
        "api": "openai-completions",
        "apiKey": "other-key",
        "models": [{"id": "demo"}],
    }}
    (directory / "models.json").write_text(json.dumps({"providers": providers}))
    if stored:
        (directory / "auth.json").write_text(json.dumps({"trustchat": {"type": "api_key", "key": "stored-key"}}))
    return directory


def marker(directory):
    return (directory / "trustchat" / "login-hint-shown").exists()


def common_args():
    return [PI, "--offline", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "-e", EXTENSION]


def run_headless(directory):
    result = subprocess.run(
        common_args() + ["--mode", "rpc", "--provider", "bootstrap", "--model", "demo"],
        cwd=directory,
        env=environment(directory),
        input='{"id":"1","type":"get_state"}\n',
        capture_output=True,
        text=True,
        timeout=15,
        check=True,
    )
    if HINT.decode() in result.stdout or marker(directory):
        raise AssertionError("A headless RPC session consumed the login hint")


def run_tui(directory, ready_extension, key=None):
    args = common_args() + ["-e", str(ready_extension), "--provider", "bootstrap", "--model", "demo"]
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 150, 0, 0))
    os.set_blocking(master, False)
    try:
        process = subprocess.Popen(
            args, cwd=directory, env=environment(directory, key), stdin=slave, stdout=slave, stderr=slave,
            start_new_session=True,
        )
    finally:
        os.close(slave)
    output = bytearray()
    ready_time = None
    deadline = time.monotonic() + 12
    try:
        while time.monotonic() < deadline:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    chunk = os.read(master, 65536)
                except OSError as error:
                    if error.errno not in (errno.EIO, errno.EAGAIN):
                        raise
                    chunk = b""
                output.extend(chunk)
            if b"PI_TEST_READY" in output and ready_time is None:
                ready_time = time.monotonic()
            if ready_time is not None and time.monotonic() - ready_time > 0.35:
                break
            if process.poll() is not None:
                break
        if ready_time is None:
            raise AssertionError(f"Pi TUI did not start: {bytes(output[-1200:])!r}")
        return {"shown": HINT in output, "marker": marker(directory)}
    finally:
        if process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait(timeout=5)
        os.close(master)


with tempfile.TemporaryDirectory(prefix="pi-trustchat-tui-") as tmp:
    base = Path(tmp)
    ready_extension = base / "ready.ts"
    # A footer marker signals readiness without replacing the extension's info notification.
    ready_extension.write_text('export default function(pi) { pi.on("session_start", (_event, ctx) => ctx.ui.setStatus("pi-test", "PI_TEST_READY")); }\n')
    no_auth = setup(base, "no-auth")
    run_headless(no_auth)
    results = {
        "first": run_tui(no_auth, ready_extension),
        "restart": run_tui(no_auth, ready_extension),
        "stored": run_tui(setup(base, "stored", stored=True), ready_extension),
        "environment": run_tui(setup(base, "environment"), ready_extension, "environment-key"),
    }
    print(json.dumps(results))
