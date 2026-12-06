import type { Router } from "h3";
import {
  createError,
  createEventStream,
  defineEventHandler,
  readBody,
  setHeader,
} from "h3";
import { Type } from "typebox";

import type { BerryApp } from "../../app.ts";
import type { ThinkingEffort } from "../../config/settings.ts";
import {
  parseSettings,
  resolveMaxOutputTokens,
  resolveThinkingEffort,
} from "../../config/settings.ts";
import { errorMessage } from "../../utils/time.ts";
import {
  idParamSchema,
  parseBody,
  parseParams,
  parseQuery,
  serveAssetFile,
} from "../http.ts";
import { summarizeDelivery, summarizeLlmCall } from "../traces.ts";

const avatarParamsSchema = Type.Object({
  kind: Type.Union([Type.Literal("user"), Type.Literal("group")]),
  id: Type.String({ minLength: 1 }),
});

const guildTaskParamSchema = Type.Object({
  task: Type.Union([
    Type.Literal("due"),
    Type.Literal("assignments"),
    Type.Literal("weekly"),
  ]),
});

const logsQuerySchema = Type.Object({
  level: Type.Optional(
    Type.Union([
      Type.Literal("debug"),
      Type.Literal("info"),
      Type.Literal("warn"),
      Type.Literal("error"),
    ]),
  ),
  scope: Type.Optional(Type.String()),
  search: Type.Optional(Type.String()),
  afterId: Type.Optional(Type.Integer()),
  limit: Type.Integer({ minimum: 1, default: 250 }),
});

const botStateBodySchema = Type.Object({
  paused: Type.Boolean({ default: false }),
});

const purgeScopeSchema = Type.Union([
  Type.Literal("llm_traces"),
  Type.Literal("archived_tape"),
  Type.Literal("runtime_logs"),
  Type.Literal("messages"),
]);

const purgeBodySchema = Type.Object({
  olderThanDays: Type.Integer({ minimum: 1, maximum: 3650, default: 7 }),
  scopes: Type.Array(purgeScopeSchema, {
    minItems: 1,
    default: ["llm_traces", "archived_tape", "runtime_logs"],
  }),
});

const STATUS_CACHE_TTL_MS = 10_000;

export function registerSystemRoutes(router: Router, berry: BerryApp): void {
  let gatewayCache: {
    expiresAt: number;
    gatewayHealth: Awaited<ReturnType<BerryApp["gateway"]["checkHealth"]>>;
    botAccount: Awaited<ReturnType<BerryApp["gateway"]["getLoginInfo"]>>;
  } | null = null;

  async function getCachedGatewayMeta(force = false) {
    const now = Date.now();

    if (!force && gatewayCache && gatewayCache.expiresAt > now) {
      return gatewayCache;
    }

    const [gatewayHealth, botAccount] = await Promise.all([
      berry.gateway.checkHealth(),
      berry.gateway.getLoginInfo(),
    ]);

    gatewayCache = {
      expiresAt: now + STATUS_CACHE_TTL_MS,
      gatewayHealth,
      botAccount,
    };

    return gatewayCache;
  }

  // Lightweight status endpoint for AppShell header & SSE updates (zero disk scans / 30d usage).
  router.get(
    "/api/admin/status",
    defineEventHandler(async () => {
      const [{ gatewayHealth, botAccount }, jobCounts] = await Promise.all([
        getCachedGatewayMeta(),
        berry.store.jobs.counts(berry.jobs.kindsForLane("background")),
      ]);

      return {
        workerRunning: berry.worker.running,
        botPaused: berry.settings.bot.paused,
        botQQ: berry.settings.bot.botQQ,
        botAccount,
        gatewayHealth,
        gatewayStreamConnected: berry.gatewayEvents.connected,
        pendingJobs: jobCounts.pending + jobCounts.running,
        activeBackgroundJobs: jobCounts.backgroundActive,
        failedJobs: jobCounts.failed,
      };
    }),
  );

  router.get(
    "/api/admin/overview",
    defineEventHandler(async () => {
      const since24h = Date.now() - 86_400 * 1000;
      const [
        { gatewayHealth, botAccount },
        jobCounts,
        gate24h,
        chats,
        todayUsage,
        storage,
        recentCallsRes,
        recentDeliveries,
      ] = await Promise.all([
        getCachedGatewayMeta(true),
        berry.store.jobs.counts(berry.jobs.kindsForLane("background")),
        berry.store.gate.summarySince(since24h),
        berry.store.chats.list(),
        berry.store.usage.todaySummary(berry.settings.bot.timezone),
        berry.store.maintenance.inspectStorage(),
        berry.store.usage.listRecent({ limit: 8 }),
        berry.store.deliveries.list(8),
      ]);

      const chatTitleByKey = new Map<string, string>(
        chats.map((c) => [c.chatKey, c.title || c.chatKey]),
      );

      return {
        workerRunning: berry.worker.running,
        botPaused: berry.settings.bot.paused,
        botQQ: berry.settings.bot.botQQ,
        botAccount,
        gatewayHealth,
        gatewayStreamConnected: berry.gatewayEvents.connected,
        pendingJobs: jobCounts.pending + jobCounts.running,
        activeBackgroundJobs: jobCounts.backgroundActive,
        failedJobs: jobCounts.failed,
        gate24h,
        chatCount: chats.length,
        activeChatCount: chats.filter((c) => c.enabled).length,
        todayUsage,
        guildApiConfigured: berry.guild.enabled,
        guildStreamConnected: berry.guildAutomation.streamConnected,
        guildPublicUrl: berry.env.guildPublicUrl,
        bunkoConfigured: berry.bunko.enabled,
        bunkoWorkspaceUrl: berry.bunko.workspaceUrl(),
        keycloakConfigured: berry.directory.enabled,
        mcpServers: berry.mcp.statuses,
        storage,
        recentCalls: recentCallsRes.items.map((call) => ({
          id: call.id,
          purpose: call.purpose,
          model: call.model,
          chatKey: call.chatKey,
          status: call.status,
          durationMs: call.durationMs,
          error: call.error,
          toolNames: call.toolCalls.slice(0, 3).map((tc) => tc.name),
          summary:
            summarizeLlmCall(call) ||
            (call.chatKey
              ? (chatTitleByKey.get(call.chatKey) ?? call.chatKey)
              : "—"),
          createdAt: call.createdAt,
        })),
        recentDeliveries: recentDeliveries.map((d) => ({
          id: d.id,
          chatKey: d.chatKey,
          chatTitle: chatTitleByKey.get(d.chatKey) ?? d.chatKey,
          kind: d.kind,
          status: d.status,
          error: d.error,
          summary: summarizeDelivery(d),
          updatedAt: d.updatedAt,
        })),
      };
    }),
  );

  router.post(
    "/api/admin/bot/state",
    defineEventHandler(async (event) => {
      const { paused } = await parseBody(event, botStateBodySchema);
      const saved = await berry.updateSettings({
        ...berry.settings,
        bot: { ...berry.settings.bot, paused },
      });

      return { botPaused: saved.bot.paused };
    }),
  );

  router.get(
    "/api/admin/logs",
    defineEventHandler(async (event) =>
      berry.logs.list(await parseQuery(event, logsQuerySchema)),
    ),
  );

  router.post(
    "/api/admin/logs/clear",
    defineEventHandler(() => {
      berry.logs.clear();

      return { ok: true };
    }),
  );

  router.get(
    "/api/admin/avatars/:kind/:id",
    defineEventHandler(async (event) => {
      const { kind, id } = await parseParams(
        event,
        avatarParamsSchema,
        "无效的头像类型",
      );
      const avatar = await berry.avatars.get(kind, id);

      setHeader(event, "Content-Type", avatar.contentType);
      setHeader(event, "Cache-Control", "public, max-age=3600");

      return avatar.data;
    }),
  );

  router.get(
    "/api/admin/assets/:id/raw",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(event, idParamSchema, "无效的附件编号");
      const asset = await berry.store.assets.get(id);

      if (!asset?.filePath) {
        throw createError({ statusCode: 404, message: "本地缓存图片不存在" });
      }

      return serveAssetFile(
        event,
        berry.store.assetsDir,
        asset.filePath,
        asset.mimeType,
        "private, max-age=86400",
      );
    }),
  );

  router.get(
    "/api/admin/events",
    defineEventHandler((event) => {
      const stream = createEventStream(event);
      const unsubscribe = berry.events.subscribe((payload) => {
        void stream.push({
          event: payload.type,
          data: JSON.stringify(payload.data),
        });
      });

      void stream.push({ event: "ping", data: String(Date.now()) });
      const keepAlive = setInterval(() => {
        void stream.push({ event: "ping", data: String(Date.now()) });
      }, 25_000);

      keepAlive.unref();

      stream.onClosed(async () => {
        clearInterval(keepAlive);
        unsubscribe();
        await stream.close();
      });

      return stream.send();
    }),
  );

  router.post(
    "/api/admin/guild/trigger/:task",
    defineEventHandler(async (event) => {
      const { task } = await parseParams(
        event,
        guildTaskParamSchema,
        "未知公会任务类型",
      );
      const { job, alreadyActive } = await berry.store.jobs.enqueueUniqueActive(
        "guild_task",
        `guild:${task}`,
        { task },
      );

      berry.worker.wake();

      return {
        queued: true,
        alreadyActive,
        jobId: job.id,
        state: job.state,
        task,
      };
    }),
  );

  router.get(
    "/api/admin/bunko/folders",
    defineEventHandler(async () => {
      const workspaceUrl = berry.bunko.workspaceUrl();

      if (!berry.bunko.enabled) {
        return { configured: false, workspaceUrl, folders: [] };
      }

      try {
        return {
          configured: true,
          workspaceUrl,
          folders: await berry.bunko.listAllFolders(),
        };
      } catch (error) {
        return {
          configured: true,
          workspaceUrl,
          folders: [],
          error: errorMessage(error),
        };
      }
    }),
  );

  router.get(
    "/api/admin/mcp",
    defineEventHandler(() => ({
      statuses: berry.mcp.statuses,
      tools: berry.mcp.tools,
    })),
  );

  router.get(
    "/api/admin/settings",
    defineEventHandler(() => {
      const rawTasks: {
        key: string;
        label: string;
        fallback?: ThinkingEffort;
        supportsThinking?: boolean;
      }[] = [
        { key: "dialog", label: "主对话" },
        { key: "subagent", label: "子代理（默认）" },
        ...berry.subagents.list().map((sub) => ({
          key: `subagent:${sub.kind}`,
          label: `子代理：${sub.title}`,
          ...(sub.thinkingEffort ? { fallback: sub.thinkingEffort } : {}),
        })),
        { key: "gate", label: "分流小模型", supportsThinking: false },
        { key: "vision", label: "图像识别", supportsThinking: false },
        { key: "report", label: "公会周报" },
        { key: "memory_update", label: "记忆提炼" },
        { key: "compaction", label: "摘要压缩" },
        { key: "style_distill", label: "群风提炼" },
        { key: "jargon_distill", label: "黑话提炼" },
        { key: "impression_update", label: "成员印象" },
      ];

      const thinkingTasks = rawTasks.map((task) => {
        const withoutKey = {
          ...berry.settings,
          mainModel: {
            ...berry.settings.mainModel,
            taskThinkingEffort: {
              ...berry.settings.mainModel.taskThinkingEffort,
            },
            taskMaxOutputTokens: {
              ...berry.settings.mainModel.taskMaxOutputTokens,
            },
          },
        };

        delete withoutKey.mainModel.taskThinkingEffort[task.key];
        delete withoutKey.mainModel.taskMaxOutputTokens[task.key];

        return {
          key: task.key,
          label: task.label,
          supportsThinking: task.supportsThinking ?? true,
          defaultThinking: resolveThinkingEffort(
            withoutKey,
            task.key,
            task.fallback,
          ),
          defaultMaxOutputTokens: resolveMaxOutputTokens(withoutKey, task.key),
        };
      });

      return {
        settings: berry.settings,
        thinkingTasks,
        envSummary: {
          gatewayUrl: berry.env.gatewayUrl,
          gatewayAccount: berry.env.gatewayAccount,
          oidcIssuer: berry.env.oidcIssuer,
          guildApiUrl: berry.env.guildApiUrl,
          guildPublicUrl: berry.env.guildPublicUrl,
          guildConfigured: berry.guild.enabled,
          guildStreamConnected: berry.guildAutomation.streamConnected,
          bunkoApiUrl: berry.env.bunkoApiUrl,
          bunkoPublicUrl: berry.bunko.workspaceUrl(),
          bunkoConfigured: berry.bunko.enabled,
        },
      };
    }),
  );

  router.put(
    "/api/admin/settings",
    defineEventHandler(async (event) => {
      const body = await readBody<unknown>(event);

      try {
        return { settings: await berry.updateSettings(parseSettings(body)) };
      } catch (error) {
        throw createError({ statusCode: 400, message: errorMessage(error) });
      }
    }),
  );

  router.get(
    "/api/admin/storage",
    defineEventHandler(() => berry.store.maintenance.inspectStorage()),
  );

  router.post(
    "/api/admin/storage/purge",
    defineEventHandler(async (event) => {
      const body = await parseBody(
        event,
        purgeBodySchema,
        "请指定有效的清理范围及大于等于 1 的保留天数",
      );

      return berry.store.maintenance.purgeData(body);
    }),
  );

  router.post(
    "/api/admin/storage/compact",
    defineEventHandler(() => berry.store.maintenance.compactDatabase()),
  );
}
