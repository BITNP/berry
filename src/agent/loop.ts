import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import type { Static, TSchema } from "typebox";

import type { RuntimeSettings, ThinkingEffort } from "../config/settings.ts";
import { resolveMaxOutputTokens } from "../config/settings.ts";
import type { Store } from "../store/index.ts";
import type { LlmToolCallSummary, TurnMessage } from "../types.ts";
import { Logger } from "../utils/logger.ts";
import { errorMessage } from "../utils/time.ts";
import { completeChat, parseModelJson, validateModelJson } from "./llm.ts";

export type { ThinkingEffort };

export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  mutating?: boolean;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface ToolLoopResult<T> {
  text: string;
  structured: T;
  turnMessages: TurnMessage[];
  mutated: boolean;
  lastPromptTokens: number;
}

const OUTPUT_UNIT_KINDS = new Set([
  "qq_forward",
  "qq_image",
  "qq_poke",
  "qq_reaction",
  "qq_reply",
]);

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) {
    return {};
  }

  const parsed = parseModelJson(raw);

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Tool arguments must be a JSON object");
  }

  return parsed as Record<string, unknown>;
}

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(",")}]`;
  }

  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`)
      .join(",")}}`;
  }

  return JSON.stringify(value);
}

export async function runChatToolLoop<S extends TSchema>(options: {
  purpose: string;
  chatKey: string | null;
  jobId?: number | null;
  messageIds?: number[];
  settings: RuntimeSettings;
  store: Store;
  systemPrompt: string;
  history: TurnMessage[];
  userContent: string;
  tools: AgentTool[];
  maxRounds: number;
  maxDurationMs?: number;
  outputSchema?: S;
  validateOutput?: (value: Static<S>) => Promise<string | null> | string | null;
  maxTokens?: number;
  temperature?: number;
  thinkingEffort?: ThinkingEffort;
}): Promise<ToolLoopResult<Static<S>>> {
  const logger = new Logger(`llm:${options.purpose}`);
  const cfg = options.settings.mainModel;

  if (!cfg.apiKey || !cfg.model) {
    throw new Error("主模型未配置 API Key 或模型名称");
  }

  const toolMap = new Map(options.tools.map((t) => [t.name, t]));
  const openAITools: ChatCompletionTool[] = options.tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: options.systemPrompt },
    ...options.history,
    { role: "user", content: options.userContent },
  ];
  const turnMessages: TurnMessage[] = [];
  const seenReadonly = new Set<string>();
  const thinkingEffort = options.thinkingEffort ?? "none";
  const maxTokens =
    options.maxTokens ??
    resolveMaxOutputTokens(options.settings, options.purpose);
  const startedAt = Date.now();
  let mutated = false;
  let corrections = 0;
  let lastPromptTokens = 0;
  let dupLoop = false;
  let wrappedUp = false;

  for (let round = 0; round < options.maxRounds; round++) {
    const overTime =
      options.maxDurationMs !== undefined &&
      round > 0 &&
      Date.now() - startedAt >= options.maxDurationMs;
    const isFinal =
      (round === options.maxRounds - 1 || overTime || dupLoop) &&
      openAITools.length > 0;

    if (isFinal && round > 0 && !wrappedUp) {
      wrappedUp = true;
      messages.push({
        role: "user",
        content: dupLoop
          ? "检测到重复调用相同只读工具，不再继续调用工具。请直接基于此前已获取的结果给出最终 JSON 答复。"
          : overTime
            ? "已达到本次执行的时长预算，不再继续调用工具。请直接基于已获取的数据给出最终 JSON 答复。"
            : "已达到工具调用上限，不再继续调用工具。请直接基于已获取的数据给出最终 JSON 答复。",
      });
    }

    let recordedCallId: number | null = null;
    const completion = await completeChat({
      apiKey: cfg.apiKey,
      baseURL: cfg.baseURL,
      model: cfg.model,
      timeoutMs: cfg.timeoutMs,
      maxRetries: 2,
      store: options.store,
      timeZone: options.settings.bot.timezone,
      purpose: options.purpose,
      chatKey: options.chatKey,
      jobId: options.jobId,
      messageIds: options.messageIds,
      onRecorded: (id) => {
        recordedCallId = id;
      },
      params: {
        messages,
        temperature: options.temperature ?? cfg.temperature,
        max_tokens: maxTokens,
        ...(!isFinal && openAITools.length > 0 ? { tools: openAITools } : {}),
        ...(thinkingEffort === "none"
          ? {}
          : { reasoning_effort: thinkingEffort }),
      },
    });
    const choice = completion.choices[0];

    if (typeof completion.usage?.prompt_tokens === "number") {
      lastPromptTokens = completion.usage.prompt_tokens;
    }

    if (!choice?.message) {
      throw new Error("模型未返回有效回复");
    }

    const assistantText = choice.message.content ?? "";
    const calls = (choice.message.tool_calls ?? []).filter(
      (c) => c.type === "function",
    );

    if (calls.length > 0) {
      const assistantTurn: TurnMessage = {
        role: "assistant",
        content: assistantText || null,
        tool_calls: calls,
      };

      messages.push(assistantTurn);
      turnMessages.push(assistantTurn);

      const results = await Promise.all(
        calls.map(async (call) => {
          const tool = toolMap.get(call.function.name);
          const t0 = performance.now();
          let ok = false;
          let toolMutated = false;
          let dup = false;
          let roKey: string | null = null;
          let payload: unknown;

          if (tool) {
            try {
              const args = parseArgs(call.function.arguments);

              if (!tool.mutating) {
                roKey = `${call.function.name}:${canonicalize(args)}`;
              }

              if (roKey && seenReadonly.has(roKey)) {
                dup = true;
                payload = {
                  ok: false,
                  error: `本轮已用相同参数调用过 ${call.function.name}，请复用已有结果直接输出最终 JSON。`,
                };
              } else {
                const res = await tool.execute(args);

                toolMutated =
                  Boolean(tool.mutating) ||
                  Boolean(
                    res &&
                    typeof res === "object" &&
                    (res as { mutated?: unknown }).mutated === true,
                  );
                ok = true;
                payload = { ok: true, result: res };
              }
            } catch (error) {
              payload = { ok: false, error: errorMessage(error) };
              logger.warn("Tool execution failed", {
                tool: call.function.name,
                error: errorMessage(error),
              });
            }
          } else {
            payload = {
              ok: false,
              error: OUTPUT_UNIT_KINDS.has(call.function.name)
                ? `${call.function.name} 不是函数工具，而是最终回复 JSON 中 units 里的输出单元，请直接输出 {"units":[{"kind":"${call.function.name}", ...}]}。`
                : `Unknown tool: ${call.function.name}`,
            };
          }

          const content = JSON.stringify(payload);

          return {
            ok,
            toolMutated,
            dup,
            roKey,
            summary: {
              id: call.id,
              name: call.function.name,
              arguments: call.function.arguments,
              ok,
              result: content,
              durationMs: Math.round(performance.now() - t0),
            } satisfies LlmToolCallSummary,
            turn: {
              role: "tool",
              tool_call_id: call.id,
              content,
            } satisfies TurnMessage,
          };
        }),
      );

      let dupCount = 0;

      for (const r of results) {
        if (r.toolMutated) {
          mutated = true;
        }

        if (r.dup) {
          dupCount++;
        } else if (r.ok && r.roKey) {
          seenReadonly.add(r.roKey);
        }

        messages.push(r.turn);
        turnMessages.push(r.turn);
      }

      if (dupCount > 0 && dupCount === results.length) {
        dupLoop = true;
      }

      if (recordedCallId !== null) {
        void options.store.usage
          .updateToolCalls(
            recordedCallId,
            results.map((r) => r.summary),
          )
          .catch(() => undefined);
      }

      continue;
    }

    const validation = options.outputSchema
      ? validateModelJson(options.outputSchema, assistantText)
      : { ok: true as const, value: undefined as Static<S> };
    const issue = validation.ok
      ? ((await options.validateOutput?.(validation.value)) ?? null)
      : validation.issue;

    if (validation.ok && !issue) {
      turnMessages.push({ role: "assistant", content: assistantText });

      return {
        text: assistantText,
        structured: validation.value,
        turnMessages,
        mutated,
        lastPromptTokens,
      };
    }

    if (corrections >= 2) {
      throw new Error(`模型输出连续两次校验失败：${issue}`);
    }

    corrections++;
    messages.push(
      { role: "assistant", content: assistantText },
      {
        role: "user",
        content:
          !validation.ok && choice.finish_reason === "length"
            ? `上一次输出达到最大长度被截断（第 ${corrections}/2 次纠正）。请大幅精简回复，只输出合法纯 JSON。`
            : validation.ok
              ? `上一次输出未通过发送前校验（第 ${corrections}/2 次纠正）：${issue}。请修正后重新输出合法 JSON，或移除无效单元。`
              : `上一次输出未通过格式校验（第 ${corrections}/2 次纠正）：${issue}。请只输出合法纯 JSON，不要附加说明或代码围栏。`,
      },
    );
  }

  throw new Error(`工具调用轮次超过上限（${options.maxRounds}）`);
}
