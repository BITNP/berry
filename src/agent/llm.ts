import { jsonrepair } from "jsonrepair";
import OpenAI from "openai";
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type { Static, TSchema } from "typebox";
import * as Value from "typebox/value";

import type { RuntimeSettings, ThinkingEffort } from "../config/settings.ts";
import {
  resolveMaxOutputTokens,
  resolveThinkingEffort,
} from "../config/settings.ts";
import type { Store } from "../store/index.ts";
import type { LlmToolCallSummary } from "../types.ts";
import { Logger } from "../utils/logger.ts";
import { errorMessage } from "../utils/time.ts";

const logger = new Logger("llm");
const clientPool = new Map<string, OpenAI>();

function getClient(
  apiKey: string,
  baseURL: string,
  timeoutMs: number,
  maxRetries: number,
): OpenAI {
  const key = `${baseURL}\0${apiKey}\0${timeoutMs}\0${maxRetries}`;
  let client = clientPool.get(key);

  if (!client) {
    if (clientPool.size >= 32) {
      clientPool.delete(clientPool.keys().next().value!);
    }

    client = new OpenAI({ apiKey, baseURL, timeout: timeoutMs, maxRetries });
    clientPool.set(key, client);
  }

  return client;
}

function buildRequestPreview(
  messages: ChatCompletionMessageParam[],
): string | null {
  const nonSystem = messages.filter((m) => m.role !== "system");

  if (nonSystem.length === 0) {
    return null;
  }

  const tail = nonSystem.slice(-6);
  const chunks =
    nonSystem.length > tail.length
      ? [`…（前略 ${nonSystem.length - tail.length} 条上下文）`]
      : [];

  for (const msg of tail) {
    const header =
      msg.role === "tool" ? `[tool:${msg.tool_call_id}]` : `[${msg.role}]`;
    const body =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .map((p) =>
                p.type === "text"
                  ? p.text
                  : p.type === "image_url"
                    ? "[image]"
                    : `[${p.type}]`,
              )
              .join("\n")
          : "";
    const calls =
      msg.role === "assistant" && msg.tool_calls?.length
        ? msg.tool_calls
            .map((c) =>
              c.type === "function"
                ? `call ${c.function.name}(${c.function.arguments.slice(0, 400)})`
                : `[${c.type}]`,
            )
            .join("\n")
        : "";

    chunks.push(
      `${header}\n${[body, calls].filter(Boolean).join("\n").slice(0, 3000)}`,
    );
  }

  return chunks.join("\n\n").slice(0, 12_000);
}

export function parseModelJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    const first = raw.indexOf("{");
    const last = raw.lastIndexOf("}");

    if (first > 0 && last > first) {
      const sliced = raw.slice(first, last + 1);

      try {
        return JSON.parse(sliced);
      } catch {
        try {
          return JSON.parse(jsonrepair(sliced));
        } catch {
          // Fall through to full-string repair.
        }
      }
    }

    return JSON.parse(jsonrepair(raw));
  }
}

export function validateModelJson<S extends TSchema>(
  schema: S,
  raw: string,
): { ok: true; value: Static<S> } | { ok: false; issue: string } {
  let parsed: unknown;

  try {
    parsed = parseModelJson(raw);
  } catch (error) {
    return { ok: false, issue: `JSON 解析失败: ${errorMessage(error)}` };
  }

  if (!Value.Check(schema, parsed)) {
    const errs = [...Value.Errors(schema, parsed)]
      .map((e) => `${e.instancePath || "/"} ${e.message}`)
      .join("; ");

    return { ok: false, issue: errs || "Schema validation failed" };
  }

  return { ok: true, value: parsed };
}

export async function completeChat(options: {
  apiKey: string;
  baseURL: string;
  model: string;
  timeoutMs: number;
  maxRetries?: number;
  store: Store;
  timeZone: string;
  purpose: string;
  chatKey?: string | null;
  jobId?: number | null;
  messageIds?: number[];
  onRecorded?: (callId: number) => void;
  params: Omit<ChatCompletionCreateParamsNonStreaming, "model" | "stream">;
}): Promise<ChatCompletion> {
  const started = performance.now();
  const requestPreview = buildRequestPreview(options.params.messages);
  const client = getClient(
    options.apiKey,
    options.baseURL,
    options.timeoutMs,
    options.maxRetries ?? 1,
  );

  function recordAsync(
    payload: Omit<
      Parameters<Store["usage"]["record"]>[0],
      | "purpose"
      | "model"
      | "chatKey"
      | "jobId"
      | "messageIds"
      | "durationMs"
      | "requestPreview"
      | "cacheWarning"
      | "timeZone"
    >,
  ) {
    void options.store.usage
      .record({
        purpose: options.purpose,
        model: options.model,
        chatKey: options.chatKey ?? null,
        jobId: options.jobId ?? null,
        messageIds: options.messageIds,
        durationMs: Math.round(performance.now() - started),
        requestPreview,
        cacheWarning: null,
        timeZone: options.timeZone,
        ...payload,
      })
      .then((rec) => payload.status === "ok" && options.onRecorded?.(rec.id))
      .catch((err) =>
        logger.warn("Failed to record LLM usage", {
          purpose: options.purpose,
          error: errorMessage(err),
        }),
      );
  }

  try {
    const completion = await client.chat.completions.create({
      model: options.model,
      ...options.params,
    } as ChatCompletionCreateParamsNonStreaming);
    const usage = completion.usage;
    const message = completion.choices[0]?.message;
    const toolCalls: LlmToolCallSummary[] = (message?.tool_calls ?? [])
      .filter((c) => c.type === "function")
      .map((c) => ({
        id: c.id,
        name: c.function.name,
        arguments: c.function.arguments.slice(0, 4000),
      }));

    recordAsync({
      status: "ok",
      inputTokens: usage?.prompt_tokens ?? 0,
      cachedInputTokens:
        usage?.prompt_tokens_details?.cached_tokens ??
        (usage as { prompt_cache_hit_tokens?: number } | undefined)
          ?.prompt_cache_hit_tokens ??
        0,
      outputTokens: usage?.completion_tokens ?? 0,
      responseText: message?.content ?? null,
      toolCalls,
    });

    return completion;
  } catch (error) {
    recordAsync({
      status: "error",
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      error: errorMessage(error),
    });

    throw error;
  }
}

export async function completeWithSettings(options: {
  settings: RuntimeSettings;
  store: Store;
  purpose: string;
  actionLabel?: string;
  chatKey?: string | null;
  jobId?: number | null;
  messageIds?: number[];
  messages: ChatCompletionMessageParam[];
  temperature?: number;
  maxTokens?: number;
  maxRetries?: number;
  thinkingEffort?: ThinkingEffort;
  jsonMode?: boolean;
}): Promise<{ completion: ChatCompletion; maxTokens: number }> {
  const cfg = options.settings.mainModel;

  if (!cfg.apiKey || !cfg.model) {
    throw new Error(
      options.actionLabel
        ? `主模型未配置，无法${options.actionLabel}`
        : "主模型未配置 API Key 或模型名称",
    );
  }

  const maxTokens =
    options.maxTokens ??
    resolveMaxOutputTokens(options.settings, options.purpose);
  const effort =
    options.thinkingEffort ??
    resolveThinkingEffort(options.settings, options.purpose);
  const completion = await completeChat({
    apiKey: cfg.apiKey,
    baseURL: cfg.baseURL,
    model: cfg.model,
    timeoutMs: cfg.timeoutMs,
    maxRetries: options.maxRetries ?? 1,
    store: options.store,
    timeZone: options.settings.bot.timezone,
    purpose: options.purpose,
    chatKey: options.chatKey,
    jobId: options.jobId,
    messageIds: options.messageIds,
    params: {
      messages: options.messages,
      temperature: options.temperature ?? cfg.temperature,
      max_tokens: maxTokens,
      ...(options.jsonMode ? { response_format: { type: "json_object" } } : {}),
      ...(effort === "none" ? {} : { reasoning_effort: effort }),
    },
  });

  return { completion, maxTokens };
}

export async function completeJson<S extends TSchema>(options: {
  settings: RuntimeSettings;
  store: Store;
  purpose: string;
  schema: S;
  systemPrompt: string;
  userContent: string;
  chatKey?: string | null;
  jobId?: number | null;
}): Promise<Static<S>> {
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: options.systemPrompt },
    { role: "user", content: options.userContent },
  ];

  for (let attempt = 0; attempt < 2; attempt++) {
    const { completion } = await completeWithSettings({
      ...options,
      messages,
      jsonMode: true,
    });
    const text = completion.choices[0]?.message?.content ?? "";
    const parsed = validateModelJson(options.schema, text);

    if (parsed.ok) {
      return parsed.value;
    }

    if (attempt === 1) {
      throw new Error(`模型输出 JSON 校验失败：${parsed.issue}`);
    }

    messages.push(
      { role: "assistant", content: text },
      {
        role: "user",
        content: `上一次输出未通过格式校验：${parsed.issue}。请只输出符合协议的纯 JSON 对象，不要附加额外说明或代码围栏。`,
      },
    );
  }

  throw new Error("模型输出 JSON 校验失败");
}
