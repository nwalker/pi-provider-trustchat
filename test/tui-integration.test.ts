import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";

const pi = process.env.PI_BIN || "pi";
const python = process.env.PYTHON || "python3";
const hasPi = spawnSync(pi, ["--version"], { stdio: "ignore" }).status === 0;
const hasPty = spawnSync(python, ["-c", "import fcntl, pty, termios"], { stdio: "ignore" }).status === 0;

test("Pi TUI shows the hint once and respects stored and environment credentials", {
  skip: (!hasPi || !hasPty) && "pi and Python with PTY support are required",
  timeout: 60_000,
}, () => {
  const result = spawnSync(python, [resolve("test/tui-login-hint.py"), pi, resolve("src/index.ts")], {
    encoding: "utf8", timeout: 50_000,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.deepEqual(JSON.parse(result.stdout), {
    first: { shown: true, marker: true },
    restart: { shown: false, marker: true },
    stored: { shown: false, marker: false },
    environment: { shown: false, marker: false },
  });
});
