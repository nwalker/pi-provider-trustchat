import type { Model } from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";

export const PROVIDER_ID = "trustchat";
export const DEFAULT_BASE_URL = "https://trustchat.wb-bank.ru:8443/v1";
export const DEFAULT_CONTEXT_WINDOW = 32_768;
export const DEFAULT_MAX_TOKENS = 4_096;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 12_000;
const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

interface ChatModel {
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap?: Model<"openai-completions">["thinkingLevelMap"];
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  compat: { maxTokensField: "max_tokens"; sendSessionAffinityHeaders: true };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function cleanString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 &&
    value === value.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
    ? value : undefined;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000
    ? value : undefined;
}

/** Only trust explicitly supplied metadata; the normal OpenAI model list has IDs only. */
export function parseModels(payload: unknown): ChatModel[] {
  const object = record(payload);
  const entries = Array.isArray(payload) ? payload : Array.isArray(object?.data) ? object.data : object?.models;
  if (!Array.isArray(entries)) throw new Error("TrustChat: invalid model list response.");
  const models: ChatModel[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const metadata = record(entry);
    const id = cleanString(typeof entry === "string" ? entry : metadata?.id);
    if (!id) throw new Error("TrustChat: model list contains an invalid model ID.");
    if (seen.has(id)) continue;
    seen.add(id);
    const contextWindow = tokenCount(metadata?.context_limit) ?? tokenCount(metadata?.context_window) ?? DEFAULT_CONTEXT_WINDOW;
    const maxTokens = Math.min(tokenCount(metadata?.output_limit) ?? tokenCount(metadata?.max_output_tokens) ?? DEFAULT_MAX_TOKENS, contextWindow);
    const image = Array.isArray(metadata?.input) && metadata.input.includes("image");
    const efforts = Array.isArray(metadata?.reasoning_efforts) ? metadata.reasoning_efforts : undefined;
    const levels = efforts ? THINKING_LEVELS.filter((level) => efforts.includes(level)) : undefined;
    const reasoning = metadata?.reasoning !== false && (levels ? levels.length > 0 : metadata?.reasoning === true);
    // Pi otherwise enables unmapped levels through high by default. Explicit nulls
    // restrict the selector to the advertised levels. TrustChat's original client
    // also sends "none" for off; accepting it does not guarantee no reasoning.
    const thinkingLevelMap: ChatModel["thinkingLevelMap"] = reasoning && levels ? {
      off: "none",
      minimal: levels.includes("minimal") ? "minimal" : null,
      low: levels.includes("low") ? "low" : null,
      medium: levels.includes("medium") ? "medium" : null,
      high: levels.includes("high") ? "high" : null,
      xhigh: levels.includes("xhigh") ? "xhigh" : null,
      max: levels.includes("max") ? "max" : null,
    } : undefined;
    models.push({
      id,
      name: cleanString(metadata?.display_name) ?? cleanString(metadata?.name) ?? id,
      reasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      input: image ? ["text", "image"] : ["text"],
      // Pi requires prices. Zero means unknown, not that TrustChat is free.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow,
      maxTokens,
      compat: { maxTokensField: "max_tokens", sendSessionAffinityHeaders: true },
    });
  }
  return models;
}

/** HTTPS is mandatory except for a local mock server. Never send keys to URL userinfo or redirects. */
export function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("TrustChat: invalid base URL.");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("TrustChat: base URL must be HTTPS without credentials, query, or fragment (HTTP is allowed for localhost).");
  }
  return url.toString().replace(/\/+$/u, "");
}

async function readLimited(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) {
    throw new Error("TrustChat: model list response is too large.");
  }
  if (!response.body) throw new Error("TrustChat: empty model list response.");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("TrustChat: model list response is too large.");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("TrustChat: invalid JSON in model list response.");
  }
}

export async function fetchModels(baseUrl: string, key: string, signal: AbortSignal): Promise<ChatModel[]> {
  signal.throwIfAborted();
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: requestSignal,
    });
  } catch {
    signal.throwIfAborted();
    throw new Error(requestSignal.aborted ? "TrustChat: model list request timed out." : "TrustChat: model list request failed.");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(response.status === 401
      ? "TrustChat: API key was rejected (HTTP 401)."
      : `TrustChat: model list request failed (HTTP ${response.status}).`);
  }
  try {
    return parseModels(await readLimited(response));
  } catch (error) {
    signal.throwIfAborted();
    if (requestSignal.aborted) throw new Error("TrustChat: model list request timed out.");
    if (error instanceof Error && error.message.startsWith("TrustChat:")) throw error;
    throw new Error("TrustChat: could not read model list response.");
  }
}

/** Rebuild definitions, rather than trusting cached URLs, headers or protocol settings. */
function restoreModels(stored: readonly unknown[], baseUrl: string): ChatModel[] | undefined {
  const input: unknown[] = [];
  for (const value of stored) {
    const model = record(value);
    if (!model || model.provider !== PROVIDER_ID || model.api !== "openai-completions" || model.baseUrl !== baseUrl) {
      return undefined;
    }
    const thinkingLevelMap = record(model.thinkingLevelMap);
    input.push({
      id: model.id,
      name: model.name,
      reasoning: model.reasoning,
      // Reconstruct only known, identity-mapped levels, never arbitrary cached
      // request parameters. Older snapshots without a map remain compatible.
      reasoning_efforts: thinkingLevelMap
        ? THINKING_LEVELS.filter((level) => thinkingLevelMap[level] === level)
        : undefined,
      input: model.input,
      context_window: model.contextWindow,
      max_output_tokens: model.maxTokens,
    });
  }
  try {
    const models = parseModels(input);
    return models.length === stored.length ? models : undefined;
  } catch {
    return undefined;
  }
}

export function createTrustChatConfig(baseUrl = process.env.TRUSTCHAT_BASE_URL || DEFAULT_BASE_URL): ProviderConfig {
  const configuredUrl = normalizeBaseUrl(baseUrl);
  return {
    name: "TrustChat",
    baseUrl: configuredUrl,
    apiKey: "$TRUSTCHAT_API_KEY",
    api: "openai-completions",
    models: [],
    async refreshModels(context) {
      const effectiveUrl = normalizeBaseUrl(context.baseUrl ?? configuredUrl);
      const cached = context.stored ? restoreModels(context.stored.models, effectiveUrl) : undefined;
      if (!context.allowNetwork || context.signal.aborted) return cached ?? [];
      const credential = context.credential;
      const key = credential?.type === "api_key" ? credential.key : undefined;
      if (!key) return cached ?? [];
      const models = await fetchModels(effectiveUrl, key, context.signal);
      context.signal.throwIfAborted();
      const persisted: Model<"openai-completions">[] = models.map((model) => ({
        ...model,
        api: "openai-completions",
        provider: PROVIDER_ID,
        baseUrl: effectiveUrl,
      }));
      await context.publish({ persist: { models: persisted, checkedAt: Date.now() } });
      return models;
    },
  };
}
