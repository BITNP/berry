import { Type } from "typebox";

import { parseChatKey } from "../utils/chat-key.ts";
import { assertCanReadChat } from "./chat.ts";
import { defineTool } from "./define.ts";
import { isAdmin } from "./types.ts";

const MEMBER_MAX_USER_MEMORIES = 5;
const MEMBER_MAX_KEY_CHARS = 64;
const MEMBER_MAX_SUMMARY_CHARS = 80;
const MEMBER_MAX_CONTENT_CHARS = 300;

export const memoryManageTool = defineTool({
  name: "memory_manage",
  description:
    '读写删轻量长期记忆（行为/活跃度约定、称呼/外号/身份映射、群别称、偏好及带 ttlDays/expiresAt 的短期提醒；架构/SOP/纪要请放 Bunko）。管理员可改全局/群聊/他人记忆；member 仅可维护本人 scope="user" 记忆（最多 5 条、<=300 字）。单群规则写 scope="chat"+targetRef，优先复用原 key 去重。',
  parameters: Type.Object(
    {
      action: Type.Union([
        Type.Literal("read"),
        Type.Literal("upsert"),
        Type.Literal("delete"),
      ]),
      scope: Type.Union([
        Type.Literal("global"),
        Type.Literal("chat"),
        Type.Literal("user"),
      ]),
      targetRef: Type.Optional(Type.String()),
      userRef: Type.Optional(Type.String()),
      key: Type.String({ minLength: 1 }),
      summary: Type.Optional(Type.String()),
      content: Type.Optional(Type.String()),
      expiresAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      ttlDays: Type.Optional(Type.Number({ minimum: 0.01, maximum: 3650 })),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    const { services, actor, ids } = ctx;
    const ownerId =
      args.scope === "global"
        ? "global"
        : args.scope === "chat"
          ? args.targetRef
            ? ids.resolveTargetChatKey(args.targetRef)
            : actor.chatKey
          : args.userRef
            ? ids.resolveUser(args.userRef)
            : (actor.senderQQ ?? "");
    const key = args.key.trim();

    if (!ownerId) {
      throw new Error("缺少有效的归属引用");
    }

    if (!key) {
      throw new Error("key 不能为空");
    }

    const admin = isAdmin(actor);

    if (args.action === "read") {
      if (args.scope === "chat") {
        const parsed = parseChatKey(ownerId);

        assertCanReadChat(ctx, parsed.kind, parsed.chatId);
      } else if (
        args.scope === "user" &&
        !admin &&
        ownerId !== actor.senderQQ
      ) {
        throw new Error("无权读取其他用户的个人记忆");
      }

      return {
        mutated: false,
        memory: await services.store.memories.get(args.scope, ownerId, key),
      };
    }

    if (!admin) {
      if (actor.role !== "member") {
        throw new Error("仅管理员或已绑定通行证的网协成员可修改长期记忆");
      }

      if (args.scope !== "user") {
        throw new Error(
          "仅管理员或网协管理层可修改或删除全局或群聊长期记忆，普通成员仅可维护本人个人记忆",
        );
      }

      if (actor.multiSpeaker || !actor.senderQQ || ownerId !== actor.senderQQ) {
        throw new Error("普通成员仅可修改或删除本人的个人记忆");
      }
    }

    if (args.action === "delete") {
      return {
        mutated: true,
        deleted: await services.store.memories.remove(args.scope, ownerId, key),
      };
    }

    const content = admin ? (args.content ?? "") : (args.content ?? "").trim();

    if (!admin) {
      if (key.length > MEMBER_MAX_KEY_CHARS) {
        throw new Error(`个人记忆 key 长度不能超过 ${MEMBER_MAX_KEY_CHARS} 字`);
      }

      if (content.length > MEMBER_MAX_CONTENT_CHARS) {
        throw new Error(
          `普通成员个人记忆内容不能超过 ${MEMBER_MAX_CONTENT_CHARS} 字，请精简后再保存`,
        );
      }

      const existing = await services.store.memories.list({
        scope: "user",
        ownerId,
      });

      if (
        !existing.some((item) => item.key === key) &&
        existing.length >= MEMBER_MAX_USER_MEMORIES
      ) {
        throw new Error(
          `每人最多保留 ${MEMBER_MAX_USER_MEMORIES} 条个人记忆，请先覆盖已有 key 或删除旧记忆后再新增`,
        );
      }
    }

    let expiresAt: number | null = null;

    if (typeof args.expiresAt === "string" && args.expiresAt.trim()) {
      const parsed = Date.parse(args.expiresAt);

      if (!Number.isFinite(parsed)) {
        throw new TypeError(`无效的 expiresAt 时间格式：${args.expiresAt}`);
      }

      expiresAt = parsed;
    } else if (args.ttlDays !== undefined) {
      expiresAt = Date.now() + Math.round(args.ttlDays * 86_400_000);
    }

    return {
      mutated: true,
      memory: await services.store.memories.upsert({
        scope: args.scope,
        ownerId,
        key,
        summary: (args.summary ?? "").slice(
          0,
          admin ? 200 : MEMBER_MAX_SUMMARY_CHARS,
        ),
        content,
        sourceMessageId: actor.triggerMessageId ?? null,
        expiresAt,
      }),
    };
  },
});
