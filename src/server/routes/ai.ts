import type { Router } from "h3";
import { createError, defineEventHandler } from "h3";
import { Type } from "typebox";

import type { BerryApp } from "../../app.ts";
import {
  idParamSchema,
  nonBlankString,
  parseBody,
  parseParams,
  parseQuery,
  stringIdParamSchema,
} from "../http.ts";
import { buildAiTraces, buildMessageTrace, buildTraceById } from "../traces.ts";

const gateQuerySchema = Type.Object({
  action: Type.Optional(
    Type.Union([
      Type.Literal("reply"),
      Type.Literal("memory"),
      Type.Literal("ignore"),
    ]),
  ),
  stage: Type.Optional(
    Type.Union([
      Type.Literal("l0_rule"),
      Type.Literal("l1_classifier"),
      Type.Literal("dry_run"),
    ]),
  ),
  chatKey: Type.Optional(Type.String()),
  search: Type.Optional(Type.String()),
  limit: Type.Integer({ minimum: 1, default: 50 }),
  offset: Type.Integer({ minimum: 0, default: 0 }),
});

const llmCallsQuerySchema = Type.Object({
  purpose: Type.Optional(Type.String()),
  excludePurpose: Type.Optional(Type.String()),
  status: Type.Optional(
    Type.Union([Type.Literal("ok"), Type.Literal("error")]),
  ),
  chatKey: Type.Optional(Type.String()),
  search: Type.Optional(Type.String()),
  limit: Type.Integer({ minimum: 1, maximum: 200, default: 80 }),
});

const jobsQuerySchema = Type.Object({
  kind: Type.Optional(Type.String()),
  lane: Type.Optional(
    Type.Union([
      Type.Literal("gate"),
      Type.Literal("dialog"),
      Type.Literal("background"),
    ]),
  ),
  state: Type.Optional(
    Type.Union([
      Type.Literal("pending"),
      Type.Literal("running"),
      Type.Literal("done"),
      Type.Literal("failed"),
    ]),
  ),
  chatKey: Type.Optional(Type.String()),
  limit: Type.Integer({ minimum: 1, maximum: 200, default: 100 }),
});

const aiTracesQuerySchema = Type.Object({
  chatKey: Type.Optional(Type.String()),
  status: Type.Optional(
    Type.Union([Type.Literal("ok"), Type.Literal("error")]),
  ),
  scope: Type.Optional(
    Type.Union([
      Type.Literal("all"),
      Type.Literal("active"),
      Type.Literal("error"),
    ]),
  ),
  purpose: Type.Optional(Type.String()),
  search: Type.Optional(Type.String()),
  limit: Type.Integer({ minimum: 1, maximum: 120, default: 60 }),
  summary: Type.Optional(Type.Boolean()),
});

const tapeQuerySchema = Type.Object({
  tapeId: Type.String({ default: "global" }),
  limit: Type.Integer({ minimum: 1, maximum: 500, default: 200 }),
  beforeId: Type.Optional(Type.Integer({ minimum: 1 })),
  afterId: Type.Optional(Type.Integer({ minimum: 1 })),
});

const usageQuerySchema = Type.Object({
  days: Type.Integer({ minimum: 1, maximum: 90, default: 30 }),
});

const dryRunBodySchema = Type.Object({
  chatKey: Type.String({ default: "group:100000" }),
  triggerMode: Type.Union(
    [Type.Literal("mention_only"), Type.Literal("smart_observe")],
    { default: "smart_observe" },
  ),
  senderName: Type.String({ default: "测试群友" }),
  userId: Type.String({ default: "10001" }),
  mentionedBot: Type.Boolean({ default: false }),
  quotedBot: Type.Boolean({ default: false }),
  text: nonBlankString,
  recentContext: Type.Array(Type.String(), { default: [] }),
});

export function registerAiRoutes(router: Router, berry: BerryApp): void {
  router.get(
    "/api/admin/gate-decisions",
    defineEventHandler(async (event) =>
      berry.store.gate.list(await parseQuery(event, gateQuerySchema)),
    ),
  );

  router.post(
    "/api/admin/gate-decisions/dry-run",
    defineEventHandler(async (event) => {
      const body = await parseBody(
        event,
        dryRunBodySchema,
        "请输入待测试的消息内容",
      );

      return berry.classifier.dryRun(berry.settings, {
        ...body,
        chatKey: body.chatKey || "group:100000",
        senderName: body.senderName || "测试群友",
        userId: body.userId || "10001",
        text: body.text.trim(),
      });
    }),
  );

  router.get(
    "/api/admin/llm-calls",
    defineEventHandler(async (event) =>
      berry.store.usage.listRecent(
        await parseQuery(event, llmCallsQuerySchema),
      ),
    ),
  );

  router.get(
    "/api/admin/ai/traces",
    defineEventHandler(async (event) =>
      buildAiTraces(berry, await parseQuery(event, aiTracesQuerySchema)),
    ),
  );

  router.get(
    "/api/admin/ai/traces/:id",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(
        event,
        stringIdParamSchema,
        "无效的追踪编号",
      );
      const trace = await buildTraceById(berry, id);

      if (!trace) {
        throw createError({ statusCode: 404, message: "追踪记录不存在" });
      }

      return trace;
    }),
  );

  router.get(
    "/api/admin/messages/:id/trace",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(event, idParamSchema, "无效的消息编号");
      const trace = await buildMessageTrace(berry, id);

      if (!trace) {
        throw createError({ statusCode: 404, message: "消息不存在" });
      }

      return trace;
    }),
  );

  router.get(
    "/api/admin/conversation",
    defineEventHandler(() => berry.store.conversations.open()),
  );

  router.post(
    "/api/admin/conversation/reset",
    defineEventHandler(async () =>
      berry.store.conversations.reset(await berry.store.messages.maxId()),
    ),
  );

  router.get(
    "/api/admin/tape",
    defineEventHandler(async (event) => {
      const query = await parseQuery(event, tapeQuerySchema);

      return {
        tapeId: query.tapeId,
        entries: await berry.store.conversations.listEntries(query),
      };
    }),
  );

  router.get(
    "/api/admin/usage",
    defineEventHandler(async (event) => {
      const { days } = await parseQuery(event, usageQuerySchema);
      const [todayUsage, buckets] = await Promise.all([
        berry.store.usage.todaySummary(berry.settings.bot.timezone),
        berry.store.usage.dailySummary(days),
      ]);

      return { todayUsage, buckets };
    }),
  );

  router.get(
    "/api/admin/jobs",
    defineEventHandler(async (event) => {
      const q = await parseQuery(event, jobsQuerySchema);
      const kinds =
        !q.kind && q.lane ? berry.jobs.kindsForLane(q.lane) : undefined;
      const [rows, counts] = await Promise.all([
        berry.store.jobs.list({
          limit: q.limit,
          kind: q.kind,
          kinds,
          state: q.state,
          chatKey: q.chatKey,
        }),
        berry.store.jobs.counts(berry.jobs.kindsForLane("background")),
      ]);
      const msgRows = await berry.store.messages.getByIds(
        berry.jobs.collectMessageIds(rows),
      );
      const messagesById = new Map(msgRows.map((m) => [m.id, m]));

      return {
        items: rows.map((job) => ({
          ...job,
          ...berry.jobs.describeJob(job, { messagesById }),
        })),
        kinds: berry.jobs.descriptors(),
        counts,
      };
    }),
  );

  router.post(
    "/api/admin/jobs/retry-failed",
    defineEventHandler(async () => {
      const retried = await berry.store.jobs.retryAllFailed();

      if (retried > 0) {
        berry.worker.wake();
      }

      return { retried };
    }),
  );

  router.post(
    "/api/admin/jobs/:id/retry",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(event, idParamSchema, "无效的任务编号");
      const retried = await berry.store.jobs.retry(id);

      if (retried) {
        berry.worker.wake();
      }

      return { retried };
    }),
  );

  router.post(
    "/api/admin/jobs/:id/cancel",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(event, idParamSchema, "无效的任务编号");

      return { cancelled: await berry.store.jobs.cancel(id) };
    }),
  );

  router.get(
    "/api/admin/deliveries",
    defineEventHandler(async (event) => {
      const { limit } = await parseQuery(
        event,
        Type.Object({
          limit: Type.Integer({ minimum: 1, maximum: 200, default: 100 }),
        }),
      );

      return { items: await berry.store.deliveries.list(limit) };
    }),
  );
}
