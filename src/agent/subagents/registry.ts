import { randomUUID } from "node:crypto";

import { Type } from "typebox";

import { resolveThinkingEffort } from "../../config/settings.ts";
import { resolveAccessRole } from "../../identity/permissions.ts";
import { chatHistoryTool } from "../../tools/chat.ts";
import { defineTool, defineToolProvider } from "../../tools/define.ts";
import { inspectMediaTool } from "../../tools/media.ts";
import { resolveTools } from "../../tools/registry.ts";
import type {
  AgentServices,
  ToolContext,
  ToolEntry,
  ToolProvider,
} from "../../tools/types.ts";
import type { JobPayloads } from "../../types.ts";
import { parseChatKey } from "../../utils/chat-key.ts";
import { Logger } from "../../utils/logger.ts";
import { errorMessage } from "../../utils/time.ts";
import type { ThinkingEffort } from "../loop.ts";
import { runChatToolLoop } from "../loop.ts";
import { ModelIds } from "../model-ids.ts";

export const ASYNC_SUBAGENT_MAX_DURATION_MS = 180_000;

const OUTPUT_SUFFIX =
  '完成检索或整理后，最终只输出一个 JSON 对象：{"brief":"准确清晰的结论（覆盖关键事实即可）","references":["可选引用来源、URL或m_*句柄"]}';
const taskOutputSchema = Type.Object(
  {
    brief: Type.String({ minLength: 1, maxLength: 16_000 }),
    references: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

export interface SubagentResult {
  brief: string;
  references: string[];
  mutated: boolean;
}

export interface SubagentDefinition {
  readonly kind: string;
  readonly title: string;
  readonly summary: string;
  readonly describeCapability: (services: AgentServices) => string;
  readonly systemPrompt: string | ((ctx: ToolContext) => string);
  readonly tools: readonly ToolEntry[];
  readonly maxRounds?: number;
  readonly maxDurationMs?: number;
  readonly thinkingEffort?: ThinkingEffort;
  readonly available?: (services: AgentServices) => boolean;
  readonly checkAvailability?: (ctx: ToolContext) => string | null;
}

export const chatAnalystDefinition: SubagentDefinition = {
  kind: "chat_analyst",
  title: "聊天记录分析",
  summary: "深度跨群/长跨度聊天记录检索、向前翻页回溯及讨论摘要",
  describeCapability: () =>
    "后台/隔离执行深度聊天检索与摘要（支持多日/跨群历史回溯及媒体展开），返回精炼结论与 m_* 引用。",
  systemPrompt:
    "你是隔离运行的聊天记录检索与摘要助手。可用 chat_history 列出/搜索/读窗口/向前拉取更早记录，用 inspect_media 展开图片语音。跨群检索仅限管理员，遇权限拒绝直接汇报。只返回精炼结论与关键 m_* 引用。",
  tools: [chatHistoryTool, inspectMediaTool],
  maxRounds: 8,
};

export class SubagentRegistry {
  #defs = new Map<string, SubagentDefinition>();
  #logger = new Logger("subagent");

  public register(...definitions: SubagentDefinition[]): this {
    for (const def of definitions) {
      const kind = def.kind.trim();

      if (!kind || this.#defs.has(kind)) {
        throw new Error(`Invalid or duplicate subagent kind: ${kind}`);
      }

      this.#defs.set(kind, def);
    }

    return this;
  }

  public get(kind: string): SubagentDefinition | undefined {
    return this.#defs.get(kind);
  }

  public list(): SubagentDefinition[] {
    return [...this.#defs.values()];
  }

  public async run(
    kind: string,
    task: string,
    ctx: ToolContext,
    options?: { fork?: boolean; maxDurationMs?: number },
  ): Promise<SubagentResult> {
    const resolved = this.#resolve(kind, ctx);

    if ("blocked" in resolved) {
      return resolved.blocked;
    }

    const { def } = resolved;
    const settings = ctx.services.getSettings();
    const prompt =
      typeof def.systemPrompt === "function"
        ? def.systemPrompt(ctx)
        : def.systemPrompt;
    const res = await runChatToolLoop({
      purpose: `subagent:${def.kind}`,
      chatKey: ctx.actor.chatKey,
      jobId: ctx.trace?.jobId ?? null,
      messageIds: ctx.trace?.messageIds,
      settings,
      store: ctx.services.store,
      systemPrompt: `${prompt}\n${OUTPUT_SUFFIX}`,
      history: [],
      userContent: JSON.stringify({ task }),
      tools: resolveTools(def.tools, ctx),
      maxRounds: def.maxRounds ?? 8,
      maxDurationMs: options?.maxDurationMs ?? def.maxDurationMs ?? 60_000,
      outputSchema: taskOutputSchema,
      thinkingEffort: resolveThinkingEffort(
        settings,
        `subagent:${def.kind}`,
        def.thinkingEffort,
      ),
    });

    return {
      brief: res.structured.brief,
      references: res.structured.references ?? [],
      mutated: res.mutated,
    };
  }

  public async runBackground(
    services: AgentServices,
    payload: JobPayloads["subagent_task"],
    options?: { jobId?: number | null },
  ): Promise<void> {
    const { store, directory } = services;
    const settings = services.getSettings();
    const [allChats, recentSenders, identity] = await Promise.all([
      store.chats.list(),
      store.messages.recentSenderIds(200),
      payload.senderId
        ? directory.byQQ(payload.senderId).catch(() => null)
        : Promise.resolve(null),
    ]);
    const kind = this.#defs.has(payload.kind)
      ? payload.kind
      : (this.#defs.keys().next().value ?? payload.kind);
    const ctx: ToolContext = {
      services,
      actor: {
        chatKey: payload.chatKey,
        senderQQ: payload.senderId,
        actorSubject: identity?.subject ?? null,
        actorName: identity?.name ?? payload.senderName,
        role: resolveAccessRole({
          userId: payload.senderId,
          adminQQs: settings.policy.adminQQs,
          permissions: identity?.permissions,
        }),
        triggerMessageId: payload.triggerMessageId,
      },
      ids: new ModelIds().seedChats(allChats).seedUsers(recentSenders),
      trace: {
        jobId: options?.jobId ?? null,
        messageIds: payload.triggerMessageId ? [payload.triggerMessageId] : [],
      },
    };
    let envelope: Record<string, unknown>;

    try {
      const r = await this.run(kind, payload.task, ctx, {
        maxDurationMs: ASYNC_SUBAGENT_MAX_DURATION_MS,
      });

      envelope = {
        ok: true,
        kind: payload.kind,
        task: payload.task,
        brief: r.brief,
        references: r.references,
      };
    } catch (error) {
      const msg = errorMessage(error);

      this.#logger.warn("Background task failed", {
        kind: payload.kind,
        chatKey: payload.chatKey,
        error: msg,
      });
      envelope = {
        ok: false,
        kind: payload.kind,
        task: payload.task,
        error: msg,
      };
    }

    await store.jobs.coalesceInvoke({
      source: "subagent_result",
      chatKey: payload.chatKey,
      kind: payload.chatKind,
      chatId: payload.chatId,
      triggerMessageIds: payload.triggerMessageId
        ? [payload.triggerMessageId]
        : [],
      senderId: payload.senderId ?? undefined,
      senderName: payload.senderName ?? undefined,
      content: `后台任务 ${payload.kind} 已执行完毕，请结合以下结果直接回复原发言人（不要重复派发同一任务）：\n${JSON.stringify(envelope)}`,
    });
    services.wakeWorker?.();
  }

  public describeCapabilities(services: AgentServices): string[] {
    const defs = this.#available(services);

    return defs.length === 0
      ? []
      : [
          "- delegate_subagent(kind, task, background?): 仅用于耗时长的大跨度/跨群深度检索（优先传 background=true 放后台异步执行释放通道）：",
          ...defs.map(
            (d) => `  * ${d.kind}: ${d.describeCapability(services)}`,
          ),
        ];
  }

  public asDelegateToolProvider(): ToolProvider {
    return defineToolProvider({
      id: "delegate_subagent",
      describe: (s) => this.describeCapabilities(s),
      resolve: (ctx) => {
        const defs = this.#available(ctx.services);

        if (defs.length === 0) {
          return [];
        }

        const tool = defineTool({
          name: "delegate_subagent",
          description: `委派后台/隔离深度检索任务（常规查询请直接调主工具）。耗时长请传 background=true。kind 可选：${defs.map((d) => `${d.kind}（${d.summary}）`).join("、")}。`,
          parameters: Type.Object(
            {
              kind: Type.String({ enum: defs.map((d) => d.kind) }),
              task: Type.String({ minLength: 1 }),
              background: Type.Optional(Type.Boolean()),
            },
            { additionalProperties: false },
          ),
          execute: async (args, runCtx) => {
            if (!args.background) {
              return this.run(args.kind, args.task, runCtx);
            }

            const resolved = this.#resolve(args.kind, runCtx);

            if ("blocked" in resolved) {
              return resolved.blocked;
            }

            const parsed = parseChatKey(runCtx.actor.chatKey);

            await runCtx.services.store.jobs.enqueue(
              "subagent_task",
              `subagent:${resolved.def.kind}:${runCtx.actor.chatKey}:${Date.now()}:${randomUUID().slice(0, 6)}`,
              runCtx.actor.chatKey,
              {
                kind: resolved.def.kind,
                task: args.task,
                chatKey: runCtx.actor.chatKey,
                chatKind: parsed.kind,
                chatId: parsed.chatId,
                senderId: runCtx.actor.senderQQ,
                senderName: runCtx.actor.actorName,
                triggerMessageId: runCtx.actor.triggerMessageId ?? null,
                fork: false,
              },
            );
            runCtx.services.wakeWorker?.();

            return {
              queued: true,
              background: true,
              kind: resolved.def.kind,
              brief:
                "已在后台启动检索任务，完成后自动回传结论。请先简短告知对方正在查询并结束本轮回复。",
              references: [],
              mutated: false,
            };
          },
        });

        return [tool.bind(ctx)];
      },
    });
  }

  #resolve(
    kind: string,
    ctx: ToolContext,
  ): { def: SubagentDefinition } | { blocked: SubagentResult } {
    const def = this.#defs.get(kind);

    if (!def) {
      throw new Error(`Unknown subagent kind: ${kind}`);
    }

    const reason =
      def.available && !def.available(ctx.services)
        ? `${def.title}当前未启用或未配置。`
        : def.checkAvailability?.(ctx);

    return reason
      ? { blocked: { brief: reason, references: [], mutated: false } }
      : { def };
  }

  #available(services: AgentServices): SubagentDefinition[] {
    return this.list().filter((d) => !d.available || d.available(services));
  }
}
