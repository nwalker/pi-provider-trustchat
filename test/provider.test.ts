import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, type ProviderConfig } from "@earendil-works/pi-coding-agent";
import { createTrustChatConfig, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, fetchModels, normalizeBaseUrl, parseModels } from "../src/provider.ts";

let server: Server;
let url: string;
let handler: (request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => void;

before(async () => {
  server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  url = `http://127.0.0.1:${address.port}/v1`;
});
after(async () => { await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())); });

function context(overrides: Partial<Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0]> = {}): Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0] {
  return {
    allowNetwork: true,
    credential: { type: "api_key", key: "test-secret" },
    signal: new AbortController().signal,
    baseUrl: url,
    publish: async () => true,
    ...overrides,
  };
}

test("normalizes model lists, preserves IDs, and uses conservative defaults", () => {
  const models = parseModels({ data: ["role/group/model-a", { id: "model-b", name: "B", context_window: 8192, max_output_tokens: 2048, input: ["text", "image"], reasoning: true }, { id: "model-b" }] });
  assert.deepEqual(models.map((m) => m.id), ["role/group/model-a", "model-b"]);
  assert.equal(models[0].contextWindow, DEFAULT_CONTEXT_WINDOW);
  assert.equal(models[0].maxTokens, DEFAULT_MAX_TOKENS);
  assert.equal(models[0].reasoning, false);
  assert.deepEqual(models[0].input, ["text"]);
  assert.equal(models[1].contextWindow, 8192);
  assert.equal(models[1].maxTokens, 2048);
  assert.equal(models[1].reasoning, true);
  assert.deepEqual(models[1].input, ["text", "image"]);
  for (const model of models) {
    assert.deepEqual(model.compat, { maxTokensField: "max_tokens", sendSessionAffinityHeaders: true });
  }
  assert.deepEqual(parseModels({ models: [] }), []);
  assert.throws(() => parseModels({ data: [{ id: "\u001b[31m" }] }), /invalid model ID/);
  assert.throws(() => parseModels({ data: [{ id: "valid" }, {}] }), /invalid model ID/);
  assert.throws(() => parseModels({ data: null }), /invalid model list/);
});

test("reads TrustChat catalog fields and exposes only advertised thinking levels", () => {
  const [model] = parseModels({ data: [{
    id: "role/glm-example", display_name: "GLM Example", context_limit: 1_000_000, output_limit: 131_072,
    input: ["text", "image", "video", "pdf"], output: ["text"], reasoning_efforts: ["low", "high", "max"], protocol: "responses",
  }] });
  assert.equal(model.name, "GLM Example");
  assert.equal(model.contextWindow, 1_000_000);
  assert.equal(model.maxTokens, 131_072);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.thinkingLevelMap, {
    off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max",
  });
  const [fallback] = parseModels([{ id: "other", context_limit: -1, context_window: 8192, output_limit: 20000, display_name: "\u001b[31m", name: "Safe" }]);
  assert.equal(fallback.contextWindow, 8192);
  assert.equal(fallback.maxTokens, 8192);
  assert.equal(fallback.name, "Safe");
  assert.deepEqual(fallback.input, ["text"]);
  assert.deepEqual(parseModels([{ id: "video-only", input: ["text", "video"] }])[0].input, ["text"]);
});

test("does not invent thinking levels from missing, unknown or disabled metadata", () => {
  const [missing, empty, unknown, some, all, disabled, legacy] = parseModels([
    { id: "missing" },
    { id: "empty", reasoning_efforts: [] },
    { id: "unknown", reasoning_efforts: ["future", null, 1, "none"] },
    { id: "some", reasoning_efforts: ["high", "future", "high"] },
    { id: "all", reasoning_efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
    { id: "disabled", reasoning: false, reasoning_efforts: ["low", "high"] },
    { id: "legacy", reasoning: true },
  ]);
  for (const model of [missing, empty, unknown, disabled]) {
    assert.equal(model.reasoning, false);
    assert.equal(model.thinkingLevelMap, undefined);
  }
  assert.equal(some.reasoning, true);
  assert.deepEqual(some.thinkingLevelMap, {
    off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null,
  });
  assert.deepEqual(all.thinkingLevelMap, {
    off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
  });
  assert.equal(legacy.reasoning, true, "existing boolean-only metadata keeps its previous behavior");
  assert.equal(legacy.thinkingLevelMap, undefined);
});

test("rejects invalid or insecure base URLs", () => {
  assert.equal(normalizeBaseUrl("https://example.test/v1///"), "https://example.test/v1");
  assert.equal(normalizeBaseUrl("http://localhost:1234/v1"), "http://localhost:1234/v1");
  for (const bad of ["http://example.test/v1", "https://user:pass@example.test/v1", "https://example.test/v1?api_key=secret", "abc"]) {
    assert.throws(() => normalizeBaseUrl(bad));
  }
});

test("discovery sends a bearer key, publishes canonical models and restores offline", async () => {
  let requests = 0;
  handler = (req, res) => {
    requests++;
    assert.equal(req.url, "/v1/models");
    assert.equal(req.headers.authorization, "Bearer test-secret");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "role/model", context_window: 64000, input: ["text", "image"], reasoning_efforts: ["low", "high", "max"] }] }));
  };
  const config = createTrustChatConfig(url);
  assert.equal(config.apiKey, "$TRUSTCHAT_API_KEY");
  let stored: Parameters<Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0]["publish"]>[0]["persist"];
  const live = await config.refreshModels!(context({ publish: async (publication) => { stored = publication.persist; return true; } }));
  assert.equal(live[0].id, "role/model");
  assert.ok(stored);
  assert.equal(stored.models[0].provider, "trustchat");
  assert.equal(stored.models[0].baseUrl, url);
  assert.ok(!JSON.stringify(stored).includes("test-secret"));
  const cached = await config.refreshModels!(context({ allowNetwork: false, stored }));
  assert.deepEqual(cached, live);
  assert.ok("thinkingLevelMap" in cached[0]);
  assert.deepEqual(cached[0].thinkingLevelMap, {
    off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max",
  });
  const modified = structuredClone(stored);
  const cachedDefinition = modified.models[0] as import("@earendil-works/pi-ai").Model<"openai-completions">;
  cachedDefinition.thinkingLevelMap = { off: "untrusted", low: "arbitrary", high: "high", max: "max" };
  const sanitized = await config.refreshModels!(context({ allowNetwork: false, stored: modified }));
  assert.ok("thinkingLevelMap" in sanitized[0]);
  assert.deepEqual(sanitized[0].thinkingLevelMap, {
    off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max",
  });
  delete cachedDefinition.thinkingLevelMap;
  cachedDefinition.reasoning = false;
  cachedDefinition.compat = { maxTokensField: "max_tokens" };
  const oldCache = await config.refreshModels!(context({ allowNetwork: false, stored: modified }));
  assert.ok("reasoning" in oldCache[0]);
  assert.equal(oldCache[0].reasoning, false, "older snapshots remain usable until refreshed");
  assert.deepEqual(oldCache[0].compat, { maxTokensField: "max_tokens", sendSessionAffinityHeaders: true }, "older snapshots gain session affinity without a network refresh");
  cachedDefinition.compat = { maxTokensField: "max_completion_tokens", sendSessionAffinityHeaders: false };
  const untrustedCompat = await config.refreshModels!(context({ allowNetwork: false, stored: modified }));
  assert.ok("reasoning" in untrustedCompat[0]);
  assert.deepEqual(untrustedCompat[0].compat, { maxTokensField: "max_tokens", sendSessionAffinityHeaders: true }, "cached protocol settings are rebuilt rather than trusted");
  assert.equal(requests, 1);
  const other = await config.refreshModels!(context({ allowNetwork: false, stored, baseUrl: "https://other.example/v1" }));
  assert.deepEqual(other, []);
});

test("errors don't publish or reveal server responses or keys", async () => {
  let published = false;
  handler = (_req, res) => { res.writeHead(401); res.end("test-secret and private upstream details"); };
  const config = createTrustChatConfig(url);
  await assert.rejects(config.refreshModels!(context({ publish: async () => { published = true; return true; } })), (err: Error) => {
    assert.match(err.message, /401/);
    assert.doesNotMatch(err.message, /test-secret|private/);
    return true;
  });
  assert.equal(published, false);
  handler = (_req, res) => { res.writeHead(200); res.end('{"data":null}'); };
  await assert.rejects(config.refreshModels!(context()), /invalid model list/);
  assert.equal(published, false);
});

test("a valid empty list replaces the previous list", async () => {
  handler = (_req, res) => { res.end('{"data":[]}'); };
  let stored: unknown;
  const config = createTrustChatConfig(url);
  const result = await config.refreshModels!(context({ publish: async (publication) => { stored = publication.persist; return true; } }));
  assert.deepEqual(result, []);
  assert.deepEqual((stored as { models: unknown[] }).models, []);
});

test("rejects redirects and oversized responses", async () => {
  let leaked = false;
  handler = (req, res) => {
    if (req.url === "/v1/models") { res.writeHead(302, { location: `${url}/redirect-target` }); res.end(); }
    else { leaked = true; res.end(); }
  };
  await assert.rejects(fetchModels(url, "secret", new AbortController().signal), /request failed/);
  assert.equal(leaked, false);
  handler = (_req, res) => { res.writeHead(200, { "content-length": String(3 * 1024 * 1024) }); res.end(); };
  await assert.rejects(fetchModels(url, "secret", new AbortController().signal), /too large/);
});

test("Pi API-key login saves credentials and supports discovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-trustchat-auth-"));
  try {
    handler = (req, res) => {
      assert.equal(req.headers.authorization, "Bearer login-secret");
      res.end('{"data":[{"id":"login-model"}]}');
    };
    const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    runtime.registerProvider("trustchat", createTrustChatConfig(url));
    let promptType: string | undefined;
    await runtime.login("trustchat", "api_key", {
      prompt: async (prompt) => { promptType = prompt.type; return "login-secret"; },
      notify: () => {},
    });
    assert.equal(promptType, "secret");
    const refresh = await runtime.refresh({ providers: ["trustchat"], allowNetwork: true });
    assert.equal(refresh.errors.size, 0);
    assert.ok((await runtime.getAvailable("trustchat")).some((model) => model.id === "login-model"));
    await runtime.logout("trustchat");
    assert.equal((await runtime.getAvailable("trustchat")).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pi model runtime sends affinity only for cache-enabled requests with a session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-trustchat-affinity-"));
  try {
    const affinityHeaders: Array<string | string[] | undefined> = [];
    const bodies: Array<Record<string, unknown>> = [];
    handler = async (req, res) => {
      if (req.url === "/v1/models") {
        res.end('{"data":[{"id":"runtime-model"}]}');
        return;
      }
      assert.equal(req.url, "/v1/chat/completions");
      let body = "";
      for await (const chunk of req) body += chunk;
      bodies.push(JSON.parse(body));
      affinityHeaders.push(req.headers["x-session-affinity"]);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", created: 1, model: "runtime-model", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", created: 1, model: "runtime-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    };
    const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    runtime.registerProvider("trustchat", createTrustChatConfig(url));
    await runtime.setRuntimeApiKey("trustchat", "test-secret");
    const refresh = await runtime.refresh({ providers: ["trustchat"], allowNetwork: true });
    assert.equal(refresh.errors.size, 0);
    const model = runtime.getModel("trustchat", "runtime-model");
    assert.ok(model);
    for (const options of [
      { sessionId: "session-a" },
      { sessionId: "session-a" },
      { sessionId: "session-b" },
      { sessionId: "session-b", cacheRetention: "none" as const },
      {},
    ]) {
      const result = await runtime.completeSimple(model, { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] }, options);
      assert.equal(result.stopReason, "stop", result.errorMessage);
    }
    assert.deepEqual(affinityHeaders, ["session-a", "session-a", "session-b", undefined, undefined]);
    assert.ok(bodies.every((body) => "max_tokens" in body && !("max_completion_tokens" in body)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("aborts an in-flight model response", async () => {
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  handler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"data":[');
    started();
  };
  const controller = new AbortController();
  const pending = fetchModels(url, "secret", controller.signal);
  await waiting;
  controller.abort();
  await assert.rejects(pending);
});

test("honors cancellation and does not fetch without a credential", async () => {
  let calls = 0;
  handler = (_req, res) => { calls++; res.end("[]"); };
  const config = createTrustChatConfig(url);
  assert.deepEqual(await config.refreshModels!(context({ credential: undefined })), []);
  assert.equal(calls, 0);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fetchModels(url, "secret", controller.signal));
  assert.equal(calls, 0);
});
