import { readFile } from "node:fs/promises";

import { Type } from "typebox";

import { checkStickerEligibility } from "../media/stickers.ts";
import type { MessageAssetRecord } from "../types.ts";
import { defineTool } from "./define.ts";
import type { ToolContext } from "./types.ts";
import { requireAdmin } from "./types.ts";

export const searchStickersTool = defineTool({
  name: "search_stickers",
  description:
    '按情绪或关键词搜索表情包库。查到后在最终 JSON 的 units 中输出 {"kind":"qq_image","stickerId":123}。',
  parameters: Type.Object(
    {
      query: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 24 })),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    const { total, libraryTotal, fallback, items } =
      await ctx.services.store.stickers.searchApproved(
        args.query ?? "",
        args.limit ?? 8,
      );

    return {
      total,
      libraryTotal,
      ...(fallback
        ? {
            fallback: true,
            note: "未精确命中关键词，已返回表情包库中的可用候选",
          }
        : {}),
      items: items.map((i) => ({
        stickerId: i.id,
        meaning: i.meaning,
        tags: i.tags,
      })),
    };
  },
});

async function resolveImageAsset(
  ctx: ToolContext,
  args: { assetId?: number; messageRef?: string },
): Promise<MessageAssetRecord> {
  const { store, media } = ctx.services;
  const firstImage = async (msgId: number) =>
    ((await store.assets.listForMessages([msgId])).get(msgId) ?? []).find(
      (a) => a.kind === "image",
    ) ?? null;

  let candidate: MessageAssetRecord | null = null;

  if (args.assetId !== undefined) {
    candidate = await store.assets.get(args.assetId);
    if (candidate?.kind !== "image") {
      throw new Error(`未找到图片附件 #${args.assetId}`);
    }
  } else if (args.messageRef?.trim()) {
    const meta = ctx.ids.resolveMessageMeta(args.messageRef.trim());
    const chatKey = meta.chatKey ?? ctx.actor.chatKey;
    const msg = await store.messages.findByOnebotId(chatKey, meta.rawId);

    if (!msg) {
      throw new Error(`未找到消息 ${args.messageRef}`);
    }

    candidate = await firstImage(msg.id);
    if (!candidate && msg.replyToMessageId) {
      const quoted = await store.messages.findByOnebotId(
        chatKey,
        msg.replyToMessageId,
      );

      if (quoted) {
        candidate = await firstImage(quoted.id);
      }
    }

    if (!candidate) {
      throw new Error(`消息 ${args.messageRef} 中不包含图片附件`);
    }
  } else {
    const recent = await store.messages.recent(ctx.actor.chatKey, 15);
    const map = await store.assets.listForMessages(recent.map((m) => m.id));

    for (let i = recent.length - 1; i >= 0 && !candidate; i--) {
      candidate =
        (map.get(recent[i]!.id) ?? []).find((a) => a.kind === "image") ?? null;
    }

    if (!candidate) {
      throw new Error("当前会话近期消息里未找到图片附件，请先发送或引用一张图");
    }
  }

  if (!candidate.filePath || !candidate.sha256) {
    await media.inspectAssetOnDemand(candidate.id).catch(() => {});
    candidate = (await store.assets.get(candidate.id)) ?? candidate;
  }

  if (!candidate.filePath || !candidate.sha256) {
    throw new Error(
      `图片附件 #${candidate.id} 尚未缓存到本地磁盘，暂时无法收录`,
    );
  }

  return candidate;
}

export const saveStickerTool = defineTool({
  name: "save_sticker",
  description:
    "仅管理员可用：把聊天中的表情包/梗图收录上架到表情包库（不收截图/报错图/普通照片；误拦时传 force=true）。",
  mutating: true,
  guard: requireAdmin("直接收录表情包"),
  parameters: Type.Object(
    {
      assetId: Type.Optional(Type.Integer({ minimum: 1 })),
      messageRef: Type.Optional(Type.String({ minLength: 1 })),
      meaning: Type.String({ minLength: 1, maxLength: 180 }),
      tags: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      force: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    const asset = await resolveImageAsset(ctx, args);
    const meaning = args.meaning.trim().slice(0, 180);

    if (!args.force) {
      const eligibility = checkStickerEligibility({
        bytes: await readFile(asset.filePath!).catch(() => undefined),
        meaning,
        transcript: asset.transcript,
      });

      if (!eligibility.ok) {
        throw new Error(
          `${eligibility.reason}（如管理员明确指定收录此图，可传 force=true 强制收录）`,
        );
      }
    }

    const cleanTags = (args.tags ?? [])
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 8);
    const tags = cleanTags.length > 0 ? cleanTags : ["表情包"];
    const { stickers } = ctx.services.store;

    if (!(await stickers.getBySha256(asset.sha256))) {
      const dup = await stickers.findByNormalizedMeaning(meaning);

      if (dup) {
        return {
          ok: true,
          stickerId: dup.id,
          created: false,
          deduplicated: true,
          meaning: dup.meaning,
          tags: dup.tags,
          status: dup.status,
          enabled: dup.enabled,
        };
      }
    }

    const reviewedBy =
      ctx.actor.actorName?.trim() ||
      (ctx.actor.senderQQ ? `QQ:${ctx.actor.senderQQ}` : "管理员");
    const { record, created } = await stickers.collectIfAbsent({
      sha256: asset.sha256,
      filePath: asset.filePath!,
      mimeType: asset.mimeType || "image/png",
      meaning,
      tags,
      sourceChatKey: asset.chatKey,
      status: "approved",
      enabled: true,
      reviewedBy,
    });
    const final = created
      ? record
      : ((await stickers.update(record.id, {
          meaning,
          tags,
          status: "approved",
          enabled: true,
          reviewedBy,
        })) ?? record);

    return {
      ok: true,
      stickerId: final.id,
      created,
      meaning: final.meaning,
      tags: final.tags,
      status: final.status,
      enabled: final.enabled,
    };
  },
});
