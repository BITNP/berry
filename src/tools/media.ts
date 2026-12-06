import { Type } from "typebox";

import { parseChatKey } from "../utils/chat-key.ts";
import { assertCanReadChat, resolveAuthorizedChat } from "./chat.ts";
import { defineTool } from "./define.ts";

export const inspectMediaTool = defineTool({
  name: "inspect_media",
  description:
    "查看图片识图、语音转写或合并转发内容，或对原图高精度细节读图。上下文 [图片内容 #N: 摘要] 细节不足时传 assetId=N 与 question 即可重新细看原图；也支持 quoteRef / messageId 与 inspectNow=true。",
  parameters: Type.Object(
    {
      assetId: Type.Optional(Type.Integer({ minimum: 1 })),
      question: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      targetRef: Type.Optional(Type.String()),
      messageId: Type.Optional(Type.Integer({ minimum: 1 })),
      quoteRef: Type.Optional(Type.String()),
      inspectNow: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    const { store, media } = ctx.services;
    const question = args.question?.trim() || null;

    if (args.assetId !== undefined) {
      const existing = await store.assets.get(args.assetId);

      if (!existing) {
        throw new Error(`未找到附件 #${args.assetId}`);
      }

      const parsed = parseChatKey(existing.chatKey);

      assertCanReadChat(ctx, parsed.kind, parsed.chatId);
      await media.waitForMessages([existing.messageId]);
      let asset = (await store.assets.get(existing.id)) ?? existing;

      if (question) {
        const { asset: resolved, detail } = await media.askImageDetail(
          asset.id,
          question,
          { jobId: ctx.trace?.jobId ?? null },
        );

        return {
          assetId: resolved.id,
          messageId: resolved.messageId,
          question,
          summary: resolved.transcript,
          detail,
        };
      }

      if (args.inspectNow && (asset.status !== "ready" || !asset.transcript)) {
        asset = await media.inspectAssetOnDemand(asset.id);
      }

      return { messageId: asset.messageId, assets: [asset] };
    }

    let targetId = args.messageId ?? null;
    let verifiedChat = false;

    if (!targetId && args.quoteRef) {
      const meta = ctx.ids.resolveMessageMeta(args.quoteRef);
      const lookupKey = meta.chatKey
        ? (() => {
            const p = parseChatKey(meta.chatKey);

            assertCanReadChat(ctx, p.kind, p.chatId);

            return meta.chatKey;
          })()
        : resolveAuthorizedChat(ctx, args.targetRef).targetChatKey;

      verifiedChat = true;
      targetId =
        (await store.messages.findByOnebotId(lookupKey, meta.rawId))?.id ??
        null;
    }

    if (!targetId) {
      throw new Error("请提供有效的 assetId、messageId 或 quoteRef");
    }

    const msgRow = await store.messages.get(targetId);

    if (!msgRow) {
      throw new Error("未找到指定消息");
    }

    if (!verifiedChat) {
      assertCanReadChat(ctx, msgRow.kind, msgRow.chatId);
    }

    await media.waitForMessages([targetId]);
    let assets = await store.assets.listForMessage(targetId);

    if (question) {
      const images = assets.filter((a) => a.kind === "image");

      if (images.length === 0) {
        throw new Error("该消息不包含图片附件，无法进行细节读图");
      }

      const details = await Promise.all(
        images.slice(0, 4).map(async (img) => {
          const res = await media.askImageDetail(img.id, question, {
            jobId: ctx.trace?.jobId ?? null,
          });

          return {
            assetId: res.asset.id,
            summary: res.asset.transcript,
            detail: res.detail,
          };
        }),
      );

      return { messageId: targetId, question, details };
    }

    if (args.inspectNow) {
      assets = await Promise.all(
        assets.map((asset) =>
          asset.status === "ready" && asset.transcript
            ? Promise.resolve(asset)
            : media.inspectAssetOnDemand(asset.id),
        ),
      );
    }

    return { messageId: targetId, assets };
  },
});
