import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import trustchat from "../src/index.ts";

type StartHandler = (event: { type: "session_start"; reason: "startup" | "reload" | "new" }, ctx: ExtensionContext) => void | Promise<void>;

function createExtension(): StartHandler {
  let start: StartHandler | undefined;
  trustchat({
    registerProvider(id: string) { assert.equal(id, "trustchat"); },
    on(event: string, handler: StartHandler) {
      assert.equal(event, "session_start");
      start = handler;
    },
  } as unknown as ExtensionAPI);
  assert.ok(start);
  return start;
}

function context(options: { configured?: boolean; mode?: "tui" | "rpc" | "json" | "print"; hasUI?: boolean; messages: string[] }): ExtensionContext {
  return {
    mode: options.mode ?? "tui",
    hasUI: options.hasUI ?? true,
    modelRegistry: {
      getProviderAuthStatus(provider: string) {
        assert.equal(provider, "trustchat");
        return { configured: options.configured ?? false };
      },
    },
    ui: { notify(message: string, type: string) { assert.equal(type, "info"); options.messages.push(message); } },
  } as unknown as ExtensionContext;
}

async function withAgentDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-trustchat-hint-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    await run(dir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

const startup = { type: "session_start", reason: "startup" } as const;
const marker = (dir: string) => join(dir, "trustchat", "login-hint-shown");

test("shows a one-line login hint once across sessions and extension reloads", async () => {
  await withAgentDir(async (dir) => {
    const messages: string[] = [];
    const start = createExtension();
    await start(startup, context({ messages }));
    assert.deepEqual(messages, ["TrustChat: run /login trustchat to connect."]);
    await access(marker(dir));
    await start({ type: "session_start", reason: "reload" }, context({ messages }));
    await createExtension()({ type: "session_start", reason: "new" }, context({ messages }));
    assert.equal(messages.length, 1);
  });
});

test("does not show or consume the hint when auth is configured or there is no TUI", async () => {
  await withAgentDir(async (dir) => {
    const messages: string[] = [];
    const start = createExtension();
    for (const options of [
      { configured: true },
      { mode: "rpc" as const },
      { mode: "json" as const, hasUI: false },
      { mode: "print" as const, hasUI: false },
      { hasUI: false },
    ]) {
      await start(startup, context({ ...options, messages }));
    }
    assert.deepEqual(messages, []);
    await assert.rejects(access(marker(dir)), { code: "ENOENT" });
    await start(startup, context({ messages }));
    assert.equal(messages.length, 1, "the hint remains available for a later interactive session");
  });
});

test("claims the hint atomically for concurrent starts", async () => {
  await withAgentDir(async () => {
    const messages: string[] = [];
    await Promise.all(Array.from({ length: 12 }, () => createExtension()(startup, context({ messages }))));
    assert.deepEqual(messages, ["TrustChat: run /login trustchat to connect."]);
  });
});

test("still displays the hint if its marker cannot be written", async () => {
  await withAgentDir(async (dir) => {
    await writeFile(join(dir, "trustchat"), "not a directory");
    const messages: string[] = [];
    await createExtension()(startup, context({ messages }));
    assert.deepEqual(messages, ["TrustChat: run /login trustchat to connect."]);
  });
});
