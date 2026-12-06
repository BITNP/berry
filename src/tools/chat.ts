import { Type } from "typebox";

import type { ChatKey, MessageRecord } from "../types.ts";
import { makeChatKey, parseChatKey } from "../utils/chat-key.ts";
import { defineTool } from "./define.ts";
import type { ToolContext } from "./types.ts";
import { isAdmin } from "./types.ts";

export function assertCanReadChat(
  ctx: ToolContext,
  kind: "group" | "private",
  chatId: string,
): void {
  if (!isAdmin(ctx.actor) && makeChatKey(kind, chatId) !== ctx.actor.chatKey) {
    throw new Error(
      "仅管理员或网协管理层可跨群或跨会话读取历史消息，当前仅可查阅本会话记录",
    );
  }
}

export function resolveAuthorizedChat(
  ctx: ToolContext,
  rawTargetRef?: string,
): { targetChatKey: ChatKey; kind: "group" | "private"; chatId: string } {
  const targetChatKey = rawTargetRef?.trim()
    ? ctx.ids.resolveTargetChatKey(rawTargetRef)
    : ctx.actor.chatKey;
  const parsed = parseChatKey(targetChatKey);

  assertCanReadChat(ctx, parsed.kind, parsed.chatId);

  return { targetChatKey, kind: parsed.kind, chatId: parsed.chatId };
}

const formatRow = (
  row: MessageRecord,
  chatKey: ChatKey,
  enriched: ReadonlyMap<number, string>,
  ids: ToolContext["ids"],
) => ({
  id: row.id,
  quoteRef: ids.messageRef(row.onebotMessageId, chatKey),
  userRef: ids.userRef(row.userId),
  senderName: row.isBot ? "树莓娘(bot)" : row.senderName,
  text: (enriched.get(row.id) ?? row.text).slice(0, 800),
  sentAt: new Date(row.sentAt).toISOString(),
});

export const chatHistoryTool = defineTool({
  name: "chat_history",
  description:
    "查询聊天记录：action=list（列可见会话）、search（按关键词/regex/userRef/时间范围/contextLines 检索）、window（读连续消息窗口含表情回应，支持 beforeId）、fetch_older（向网关拉取更早记录）。跨群仅管理员可用。",
  parameters: Type.Object(
    {
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("search"),
        Type.Literal("window"),
        Type.Literal("fetch_older"),
      ]),
      targetRef: Type.Optional(Type.String()),
      includeGatewayGroups: Type.Optional(Type.Boolean()),
      query: Type.Optional(Type.String()),
      regex: Type.Optional(Type.Boolean()),
      userRef: Type.Optional(Type.String()),
      contextLines: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
      startTimeIso: Type.Optional(Type.String()),
      endTimeIso: Type.Optional(Type.String()),
      beforeId: Type.Optional(Type.Integer()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })),
      pages: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
      countPerPage: Type.Optional(Type.Integer({ minimum: 50, maximum: 500 })),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    const { store, gateway, media } = ctx.services;
    const { actor, ids } = ctx;
    const admin = isAdmin(actor);

    if (args.action === "list") {
      const visible = (await store.chats.list()).filter(
        (c) => admin || c.chatKey === actor.chatKey,
      );
      const seen = new Set<string>(visible.map((c) => c.chatKey));
      const chats = visible.map((c) => ({
        targetRef:
          c.kind === "group" ? ids.groupRef(c.chatId) : ids.userRef(c.chatId),
        kind: c.kind,
        title: c.title,
        enabled: c.enabled,
        triggerMode: c.triggerMode,
      }));

      if (args.includeGatewayGroups && admin && gateway.configured) {
        const mode = ctx.services.getSettings().policy.groupDefaultMode;

        for (const g of await gateway.getGroupList().catch(() => [])) {
          const key = makeChatKey("group", String(g.group_id));

          if (!seen.has(key)) {
            seen.add(key);
            chats.push({
              targetRef: ids.groupRef(String(g.group_id)),
              kind: "group",
              title: g.group_name,
              enabled: true,
              triggerMode: mode,
            });
          }
        }
      }

      return { total: chats.length, chats };
    }

    const { targetChatKey, kind, chatId } = resolveAuthorizedChat(
      ctx,
      args.targetRef,
    );

    if (args.action === "fetch_older") {
      if (!gateway.configured) {
        throw new Error("message-gateway 未配置，无法拉取远端历史记录");
      }

      const res = await gateway.syncChatHistory(kind, chatId, {
        mode: "older",
        count: args.countPerPage ?? 200,
        maxPages: args.pages ?? 2,
      });
      const oldest = await store.messages.oldest(targetChatKey);

      return {
        fetched: res.fetched,
        imported: res.imported,
        pages: res.pages,
        reachedStart: res.reachedStart,
        localOldestSentAt: oldest
          ? new Date(oldest.sentAt).toISOString()
          : null,
      };
    }

    if (args.action === "search") {
      const startMs = args.startTimeIso
        ? Date.parse(args.startTimeIso)
        : Number.NaN;
      const endMs = args.endTimeIso ? Date.parse(args.endTimeIso) : Number.NaN;
      const validStart = Number.isFinite(startMs) ? startMs : undefined;
      const validEnd = Number.isFinite(endMs) ? endMs : undefined;
      const ctxLines = args.contextLines ?? 0;

      if (gateway.configured) {
        await gateway.warmChatHistory(kind, chatId, 200);
        if (validStart !== undefined) {
          const oldest = await store.messages.oldest(targetChatKey);

          if (!oldest || oldest.sentAt > validStart) {
            await gateway
              .syncChatHistory(kind, chatId, {
                mode: "older",
                count: 200,
                maxPages: 4,
                targetStartTimeMs: validStart,
              })
              .catch(() => undefined);
          }
        }
      }

      const matches = await store.messages.search(targetChatKey, {
        query: args.query,
        regex: args.regex,
        userId: args.userRef?.trim()
          ? ids.resolveUser(args.userRef)
          : undefined,
        startTimeMs: validStart,
        endTimeMs: validEnd,
        limit: args.limit ?? 60,
      });
      const matchIds = new Set(matches.map((r) => r.id));
      const rows =
        ctxLines > 0
          ? await store.messages.expandContext(targetChatKey, matches, ctxLines)
          : matches;
      const [enriched, oldest] = await Promise.all([
        media.enrichMessagesText(targetChatKey, rows, ids),
        store.messages.oldest(targetChatKey),
      ]);

      return {
        chatType: kind,
        matchCount: matches.length,
        count: rows.length,
        localOldestSentAt: oldest
          ? new Date(oldest.sentAt).toISOString()
          : null,
        messages: rows.map((row) => ({
          ...formatRow(row, targetChatKey, enriched, ids),
          ...(ctxLines > 0 ? { matched: matchIds.has(row.id) } : {}),
        })),
      };
    }

    const limit = args.limit ?? 50;

    if (gateway.configured) {
      await gateway.warmChatHistory(kind, chatId, Math.max(100, limit));
    }

    let rows = await store.messages.recent(targetChatKey, limit, {
      beforeId: args.beforeId,
    });

    if (rows.length < limit && gateway.configured) {
      const synced = await gateway
        .syncChatHistory(kind, chatId, {
          mode: "older",
          count: Math.max(100, limit),
          maxPages: 2,
        })
        .catch(() => null);

      if (synced && synced.imported > 0) {
        rows = await store.messages.recent(targetChatKey, limit, {
          beforeId: args.beforeId,
        });
      }
    }

    const [enriched, reactionMap, oldest] = await Promise.all([
      media.enrichMessagesText(targetChatKey, rows, ids),
      store.reactions.aggregateForMessages(
        targetChatKey,
        rows.map((r) => r.onebotMessageId),
      ),
      store.messages.oldest(targetChatKey),
    ]);
    const reactorIds = new Set(
      [...reactionMap.values()].flatMap((list) =>
        list.flatMap((r) => r.userIds),
      ),
    );
    const reactorNames =
      reactorIds.size > 0
        ? await media.resolveUserNames(targetChatKey, reactorIds, rows)
        : new Map<string, string>();
    const botQQ = ctx.services.getSettings().bot.botQQ;

    return {
      count: rows.length,
      localOldestSentAt: oldest ? new Date(oldest.sentAt).toISOString() : null,
      messages: rows.map((row) => ({
        ...formatRow(row, targetChatKey, enriched, ids),
        reactions: (reactionMap.get(row.onebotMessageId) ?? []).map((r) => ({
          emojiId: r.emojiId,
          emojiName: r.emojiName,
          count: r.count,
          users: r.userIds.map((uid) => {
            const self = uid === "bot" || (Boolean(botQQ) && uid === botQQ);

            return {
              userRef:
                !self && uid && uid !== "unknown" ? ids.userRef(uid) : null,
              name: self
                ? "树莓娘"
                : (reactorNames.get(uid) ??
                  (uid === "unknown" ? "未知用户" : null)),
            };
          }),
        })),
      })),
    };
  },
});
