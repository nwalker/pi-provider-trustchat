import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

const pi = process.env.PI_BIN || "pi";
const hasPi = spawnSync(pi, ["--version"], { stdio: "ignore" }).status === 0;
const extension = resolve("src/index.ts");

type RpcRecord = Record<string, any>;
class Rpc {
  process: ChildProcessWithoutNullStreams;
  records: RpcRecord[] = [];
  stderr = "";
  pending = "";
  nextId = 0;
  constructor(args: string[], env: NodeJS.ProcessEnv) {
    this.process = spawn(pi, args, { env, stdio: "pipe" });
    this.process.stdout.setEncoding("utf8");
    this.process.stdout.on("data", (chunk: string) => {
      this.pending += chunk;
      for (;;) {
        const newline = this.pending.indexOf("\n");
        if (newline < 0) break;
        const line = this.pending.slice(0, newline);
        this.pending = this.pending.slice(newline + 1);
        if (line.trim()) this.records.push(JSON.parse(line));
      }
    });
    this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (chunk: string) => { this.stderr += chunk; });
  }
  async waitFor(predicate: (record: RpcRecord) => boolean, timeout = 15_000): Promise<RpcRecord> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const match = this.records.find(predicate);
      if (match) return match;
      if (this.process.exitCode !== null) throw new Error(`pi exited ${this.process.exitCode}: ${this.stderr}`);
      await delay(25);
    }
    throw new Error(`timed out waiting for pi: ${this.stderr}`);
  }
  async command(type: string, fields: RpcRecord = {}): Promise<RpcRecord> {
    const id = String(++this.nextId);
    this.process.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    const response = await this.waitFor((item) => item.type === "response" && item.id === id);
    assert.equal(response.success, true, JSON.stringify(response));
    return response;
  }
  async close(): Promise<void> {
    this.process.stdin.end();
    if (this.process.exitCode === null) await Promise.race([once(this.process, "exit"), delay(5000, undefined, { ref: false })]);
    if (this.process.exitCode === null) this.process.kill("SIGKILL");
  }
}

async function jsonBody(req: IncomingMessage): Promise<any> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(Buffer.from(part));
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

function sse(res: ServerResponse, choices: unknown[], model: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const choice of choices) {
    res.write(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", created: 1, model, choices: [choice] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

test("Pi sends session affinity, streams and calls tools, and restores cached models", { skip: !hasPi && "pi executable not installed", timeout: 45_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-trustchat-test-"));
  let modelsStatus = 200;
  const modelAuth: string[] = [];
  const requests: any[] = [];
  const affinityHeaders: Array<string | string[] | undefined> = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      modelAuth.push(req.headers.authorization ?? "");
      res.writeHead(modelsStatus, { "content-type": "application/json" });
      res.end(modelsStatus === 200 ? JSON.stringify({ data: [
        { id: "role/demo-model", display_name: "Demo Model", context_limit: 64000, output_limit: 8000, input: ["text", "image", "video"], reasoning_efforts: ["low", "high", "max"] },
        { id: "role/no-affinity" },
      ] }) : "private error");
      return;
    }
    if (req.url === "/v1/chat/completions") {
      assert.equal(req.headers.authorization, modelsStatus === 401 ? "Bearer stored-secret" : "Bearer environment-secret");
      const body = await jsonBody(req);
      requests.push(body);
      affinityHeaders.push(req.headers["x-session-affinity"]);
      if (body.messages.some((message: any) => message.role === "tool")) {
        sse(res, [
          { index: 0, delta: { role: "assistant", content: "mock complete" }, finish_reason: null },
          { index: 0, delta: {}, finish_reason: "stop" },
        ], body.model);
      } else {
        sse(res, [
          { index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"printf mock-tool-result"}' } }] }, finish_reason: null },
          { index: 0, delta: {}, finish_reason: "tool_calls" },
        ], body.model);
      }
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test address");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    PI_CODING_AGENT_DIR: dir,
    TRUSTCHAT_BASE_URL: baseUrl,
    TRUSTCHAT_API_KEY: "environment-secret",
    NO_COLOR: "1",
  };
  // A separate mock CoreInfra-like provider uses the same model ID.
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: {
    coreinfra: { baseUrl, api: "openai-completions", apiKey: "other-key", models: [{ id: "role/demo-model" }] },
    trustchat: { modelOverrides: {
      "role/demo-model": { contextWindow: 48000 },
      "role/no-affinity": { compat: { sendSessionAffinityHeaders: false } },
    } },
  } }));
  const rpc = new Rpc(["--mode", "rpc", "--no-session", "--no-extensions", "-e", extension, "--provider", "coreinfra", "--model", "role/demo-model"], env);
  try {
    let available: RpcRecord[] = [];
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const response = await rpc.command("get_available_models");
      available = response.data.models;
      if (available.some((model) => model.provider === "trustchat")) break;
      await delay(100);
    }
    assert.ok(available.some((model) => model.provider === "coreinfra" && model.id === "role/demo-model"), rpc.stderr);
    const discovered = available.find((model) => model.provider === "trustchat" && model.id === "role/demo-model");
    assert.ok(discovered, rpc.stderr);
    assert.equal(discovered.contextWindow, 48000, "Pi modelOverrides must apply");
    assert.equal(discovered.maxTokens, 8000);
    assert.equal(discovered.name, "Demo Model");
    assert.equal(discovered.reasoning, true);
    assert.deepEqual(discovered.input, ["text", "image"], "image input is discovered from the catalog");
    assert.equal(discovered.compat.maxTokensField, "max_tokens");
    assert.equal(discovered.compat.sendSessionAffinityHeaders, true);
    const noAffinityModel = available.find((model) => model.provider === "trustchat" && model.id === "role/no-affinity");
    assert.equal(noAffinityModel?.compat.sendSessionAffinityHeaders, false, "modelOverrides can disable affinity for a model");
    await rpc.command("set_model", { provider: "trustchat", modelId: "role/demo-model" });
    const sessionId = (await rpc.command("get_state")).data.sessionId;
    assert.equal(typeof sessionId, "string");
    assert.ok(sessionId.length > 0);
    assert.deepEqual((await rpc.command("get_available_thinking_levels")).data.levels, ["off", "low", "high", "max"]);
    await rpc.command("set_thinking_level", { level: "high" });
    await rpc.command("prompt", {
      message: "run the test",
      images: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR4nO3NsQkAAAjAsP7/tF7hIASyp5pjAoFAIBAIBAKB4EmwOkv8Lm7+zY4AAAAASUVORK5CYII=" }],
    });
    await rpc.waitFor((event) => event.type === "agent_settled", 20_000);
    const messages = (await rpc.command("get_messages")).data.messages;
    assert.ok(messages.some((message: any) => message.role === "toolResult" && JSON.stringify(message.content).includes("mock-tool-result")), JSON.stringify(messages));
    assert.ok(messages.some((message: any) => message.role === "assistant" && JSON.stringify(message.content).includes("mock complete")), JSON.stringify(messages));
    assert.equal(requests.length, 2);
    assert.deepEqual(affinityHeaders, [sessionId, sessionId], "tool continuation uses the same session affinity");
    assert.equal(requests[0].model, "role/demo-model");
    assert.ok("max_tokens" in requests[0]);
    assert.ok(!("max_completion_tokens" in requests[0]));
    assert.equal(requests[0].reasoning_effort, "high");
    assert.equal(requests[1].reasoning_effort, "high");
    assert.ok(Array.isArray(requests[0].tools));
    const user = requests[0].messages.find((message: any) => message.role === "user");
    assert.ok(user.content.some((part: any) => part.type === "image_url" && part.image_url.url.startsWith("data:image/png;base64,")), JSON.stringify(user));
    assert.ok(requests[1].messages.some((message: any) => message.role === "tool"));
    for (const [level, expected] of [["low", "low"], ["max", "max"], ["off", "none"]]) {
      const settled = rpc.records.filter((item) => item.type === "agent_settled").length;
      await rpc.command("set_thinking_level", { level });
      await rpc.command("prompt", { message: `test ${level}` });
      await rpc.waitFor((event) => event.type === "agent_settled" && rpc.records.filter((item) => item.type === "agent_settled").length > settled, 20_000);
      assert.equal(requests.at(-1).reasoning_effort, expected);
    }
    assert.ok(affinityHeaders.every((value) => value === sessionId), "successive turns use the session ID");

    const newSession = await rpc.command("new_session");
    assert.equal(newSession.data.cancelled, false);
    const newSessionId = (await rpc.command("get_state")).data.sessionId;
    assert.equal(typeof newSessionId, "string");
    assert.notEqual(newSessionId, sessionId);
    await rpc.command("set_model", { provider: "trustchat", modelId: "role/demo-model" });
    const beforeNewSession = requests.length;
    const settledBeforeNewSession = rpc.records.filter((item) => item.type === "agent_settled").length;
    await rpc.command("prompt", { message: "test new session" });
    await rpc.waitFor((event) => event.type === "agent_settled" && rpc.records.filter((item) => item.type === "agent_settled").length > settledBeforeNewSession, 20_000);
    assert.equal(requests.length, beforeNewSession + 2);
    assert.deepEqual(affinityHeaders.slice(beforeNewSession), [newSessionId, newSessionId], "a new session uses a different affinity");

    await rpc.command("set_model", { provider: "trustchat", modelId: "role/no-affinity" });
    const beforeOptOut = requests.length;
    const settledBeforeOptOut = rpc.records.filter((item) => item.type === "agent_settled").length;
    await rpc.command("prompt", { message: "test affinity override" });
    await rpc.waitFor((event) => event.type === "agent_settled" && rpc.records.filter((item) => item.type === "agent_settled").length > settledBeforeOptOut, 20_000);
    assert.equal(requests.length, beforeOptOut + 1);
    assert.equal(affinityHeaders.at(-1), undefined, "explicit model override disables affinity");
    assert.ok("max_tokens" in requests.at(-1), "overriding affinity preserves max_tokens compatibility");
    const cache = await readFile(join(dir, "models-store.json"), "utf8");
    assert.ok(!cache.includes("environment-secret"));
    assert.ok(modelAuth.every((value) => value === "Bearer environment-secret"));
    modelsStatus = 401;
  } finally {
    await rpc.close();
  }
  {
    // --list-models reads the cache without a network refresh, including offline.
    const beforeOffline = modelAuth.length;
    const listing = spawnSync(pi, ["--no-extensions", "-e", extension, "--list-models", "demo-model"], {
      env: { ...env, PI_OFFLINE: "1" }, encoding: "utf8", timeout: 10_000,
    });
    assert.equal(listing.status, 0, listing.stderr);
    assert.match(listing.stdout, /trustchat\s+role\/demo-model/);
    assert.match(listing.stdout, /coreinfra\s+role\/demo-model/);
    assert.equal(modelAuth.length, beforeOffline);

    // With a stored key, Pi must prefer it to the environment key. A failed
    // refresh leaves the previous catalog available after restart.
    await writeFile(join(dir, "auth.json"), JSON.stringify({ trustchat: { type: "api_key", key: "stored-secret" } }));
    const before = modelAuth.length;
    const restarted = new Rpc(["--mode", "rpc", "--no-session", "--no-extensions", "-e", extension, "--provider", "coreinfra", "--model", "role/demo-model"], env);
    try {
      const deadline = Date.now() + 10_000;
      while (modelAuth.length === before && Date.now() < deadline) await delay(25);
      assert.ok(modelAuth.length > before, restarted.stderr);
      assert.equal(modelAuth.at(-1), "Bearer stored-secret");
      const models = (await restarted.command("get_available_models")).data.models as RpcRecord[];
      const cachedModel = models.find((model) => model.provider === "trustchat" && model.id === "role/demo-model");
      assert.ok(cachedModel);
      assert.deepEqual(cachedModel.input, ["text", "image"], "image capability survives cached-model restoration");
      assert.equal(cachedModel.compat.sendSessionAffinityHeaders, true, "affinity survives cached-model restoration");
      await restarted.command("set_model", { provider: "trustchat", modelId: "role/demo-model" });
      assert.deepEqual((await restarted.command("get_available_thinking_levels")).data.levels, ["off", "low", "high", "max"], "thinking levels survive cached-model restoration");
      const restartedSessionId = (await restarted.command("get_state")).data.sessionId;
      const beforeCachedRequest = requests.length;
      await restarted.command("prompt", { message: "test cached model" });
      await restarted.waitFor((event) => event.type === "agent_settled", 20_000);
      assert.equal(requests.length, beforeCachedRequest + 2);
      assert.deepEqual(affinityHeaders.slice(beforeCachedRequest), [restartedSessionId, restartedSessionId], "cached models send affinity after a failed refresh");
      const cache = await readFile(join(dir, "models-store.json"), "utf8");
      assert.ok(cache.includes("role/demo-model"));
      assert.ok(!cache.includes("stored-secret"));
    } finally {
      await restarted.close();
    }
  }
});
