import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import { fileTypeFromBuffer } from "file-type";
import type { Router } from "h3";
import { createError, defineEventHandler } from "h3";
import { Type } from "typebox";

import type { BerryApp } from "../../app.ts";
import { verifySignedStickerParams } from "../../media/stickers.ts";
import type { ChatKey } from "../../types.ts";
import {
  getAdminSession,
  idParamSchema,
  parseBody,
  parseParams,
  parseQuery,
  reviewStatusSchema,
  serveAssetFile,
} from "../http.ts";

const memoryScopeSchema = Type.Union([
  Type.Literal("global"),
  Type.Literal("chat"),
  Type.Literal("user"),
]);

const jargonCreateSchema = Type.Object({
  term: Type.String({ minLength: 1, maxLength: 48 }),
  aliases: Type.Optional(Type.Array(Type.String())),
  meaning: Type.String({ minLength: 1, maxLength: 240 }),
  status: Type.Optional(reviewStatusSchema),
});

const jargonPatchSchema = Type.Partial(jargonCreateSchema);

const userIdParamSchema = Type.Object({
  userId: Type.String({ minLength: 1 }),
});

const ALLOWED_STICKER_MIMES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const MAX_STICKER_UPLOAD_BYTES = 8 * 1024 * 1024;
const NAME_CACHE_TTL_MS = 5 * 60 * 1000;

const reviewerName = (session: { name: string; subject: string }): string =>
  session.name.trim() || session.subject;

export function registerKnowledgeRoutes(router: Router, berry: BerryApp): void {
  const memberNameCache = new Map<
    string,
    { name: string; expiresAt: number }
  >();

  async function cachedMemberName(
    userId: string,
    stored: string,
  ): Promise<string> {
    const now = Date.now();
    const hit = memberNameCache.get(userId);

    if (hit && hit.expiresAt > now) {
      return hit.name || stored;
    }

    const name = (await berry.social.resolveMemberName(userId)) || "";

    memberNameCache.set(userId, { name, expiresAt: now + NAME_CACHE_TTL_MS });

    return name || stored;
  }

  // Memories
  router.get(
    "/api/admin/memories",
    defineEventHandler(async (event) => {
      const query = await parseQuery(
        event,
        Type.Object({
          scope: Type.Optional(memoryScopeSchema),
          ownerId: Type.Optional(Type.String()),
        }),
      );

      return { items: await berry.store.memories.list(query) };
    }),
  );

  router.put(
    "/api/admin/memories",
    defineEventHandler(async (event) =>
      berry.store.memories.upsert(
        await parseBody(
          event,
          Type.Object({
            scope: memoryScopeSchema,
            ownerId: Type.String({ default: "" }),
            key: Type.String({ minLength: 1 }),
            summary: Type.String({ default: "" }),
            content: Type.String({ default: "" }),
            expiresAt: Type.Optional(
              Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
            ),
          }),
        ),
      ),
    ),
  );

  router.delete(
    "/api/admin/memories",
    defineEventHandler(async (event) => {
      const { scope, ownerId, key } = await parseQuery(
        event,
        Type.Object({
          scope: memoryScopeSchema,
          ownerId: Type.String({ default: "" }),
          key: Type.String({ default: "" }),
        }),
      );

      return {
        deleted: await berry.store.memories.remove(scope, ownerId, key),
      };
    }),
  );

  // Jargon dictionary
  router.get(
    "/api/admin/jargon",
    defineEventHandler(async (event) => {
      const query = await parseQuery(
        event,
        Type.Object({
          status: Type.Optional(reviewStatusSchema),
          search: Type.Optional(Type.String()),
        }),
      );

      return { items: await berry.store.jargon.list(query) };
    }),
  );

  router.post(
    "/api/admin/jargon",
    defineEventHandler(async (event) =>
      berry.store.jargon.upsert({
        ...(await parseBody(event, jargonCreateSchema)),
        source: "manual",
      }),
    ),
  );

  router.patch(
    "/api/admin/jargon/:id",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(
        event,
        idParamSchema,
        "无效的黑话词条 ID",
      );
      const updated = await berry.store.jargon.update(
        id,
        await parseBody(event, jargonPatchSchema),
      );

      if (!updated) {
        throw createError({ statusCode: 404, message: "词条不存在" });
      }

      return updated;
    }),
  );

  router.delete(
    "/api/admin/jargon/:id",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(
        event,
        idParamSchema,
        "无效的黑话词条 ID",
      );

      return { deleted: await berry.store.jargon.remove(id) };
    }),
  );

  router.post(
    "/api/admin/jargon/distill",
    defineEventHandler(async (event) => {
      const { chatKey } = await parseBody(
        event,
        Type.Object({ chatKey: Type.String({ minLength: 1 }) }),
      );

      return {
        ok: true,
        ...(await berry.social.distillChatJargon(chatKey as ChatKey)),
      };
    }),
  );

  // Member impressions
  router.get(
    "/api/admin/impressions",
    defineEventHandler(async (event) => {
      const query = await parseQuery(
        event,
        Type.Object({ search: Type.Optional(Type.String()) }),
      );
      const rows = await berry.store.impressions.list();
      const resolved = await Promise.all(
        rows.map(async (item) => {
          const displayName = await cachedMemberName(
            item.userId,
            item.displayName,
          );

          return displayName === item.displayName
            ? item
            : { ...item, displayName };
        }),
      );
      const kw = query.search?.trim().toLowerCase() ?? "";

      return {
        items: kw
          ? resolved.filter(
              (item) =>
                item.userId.includes(kw) ||
                item.displayName.toLowerCase().includes(kw) ||
                item.impression.toLowerCase().includes(kw),
            )
          : resolved,
      };
    }),
  );

  router.put(
    "/api/admin/impressions/:userId",
    defineEventHandler(async (event) => {
      const { userId } = await parseParams(
        event,
        userIdParamSchema,
        "无效成员 QQ 号",
      );
      const body = await parseBody(
        event,
        Type.Object({
          displayName: Type.Optional(Type.String({ maxLength: 64 })),
          impression: Type.String({ minLength: 1, maxLength: 120 }),
          locked: Type.Optional(Type.Boolean()),
        }),
      );
      const displayName =
        body.displayName?.trim() ||
        (await cachedMemberName(userId, "")) ||
        undefined;

      return berry.store.impressions.upsert({
        userId,
        displayName,
        impression: body.impression,
        source: "manual",
        locked: body.locked ?? true,
      });
    }),
  );

  router.delete(
    "/api/admin/impressions/:userId",
    defineEventHandler(async (event) => {
      const { userId } = await parseParams(
        event,
        userIdParamSchema,
        "无效成员 QQ 号",
      );

      return { deleted: await berry.store.impressions.remove(userId) };
    }),
  );

  router.post(
    "/api/admin/impressions/:userId/refresh",
    defineEventHandler(async (event) => {
      const { userId } = await parseParams(
        event,
        userIdParamSchema,
        "无效成员 QQ 号",
      );

      memberNameCache.delete(userId);

      return {
        ok: true,
        item: await berry.social.refreshMemberImpression(userId, {
          force: true,
        }),
      };
    }),
  );

  // Stickers library
  router.get(
    "/api/admin/stickers",
    defineEventHandler(async (event) => {
      const query = await parseQuery(
        event,
        Type.Object({
          status: Type.Optional(reviewStatusSchema),
          enabled: Type.Optional(Type.Boolean()),
          search: Type.Optional(Type.String()),
        }),
      );

      return { items: await berry.store.stickers.list(query) };
    }),
  );

  // Public signed short-lived route for OneBot/NapCat image fetch (outside /api/admin).
  router.get(
    "/api/media/stickers/:id",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(event, idParamSchema, "无效的表情包 ID");
      const query = await parseQuery(
        event,
        Type.Object({
          exp: Type.Integer({ minimum: 1 }),
          sig: Type.String({ minLength: 1 }),
        }),
      );

      if (
        !verifySignedStickerParams({
          secret: berry.env.gatewayToken,
          stickerId: id,
          exp: query.exp,
          sig: query.sig,
        })
      ) {
        throw createError({
          statusCode: 403,
          message: "表情包签名无效或已过期",
        });
      }

      const sticker = await berry.store.stickers.get(id);

      if (
        sticker?.status !== "approved" ||
        !sticker.enabled ||
        !sticker.filePath
      ) {
        throw createError({ statusCode: 404, message: "表情包不存在" });
      }

      return serveAssetFile(
        event,
        berry.store.assetsDir,
        sticker.filePath,
        sticker.mimeType,
        "private, max-age=300",
      );
    }),
  );

  router.get(
    "/api/admin/stickers/:id/file",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(event, idParamSchema, "无效的表情包 ID");
      const sticker = await berry.store.stickers.get(id);

      if (!sticker?.filePath) {
        throw createError({ statusCode: 404, message: "表情包不存在" });
      }

      return serveAssetFile(
        event,
        berry.store.assetsDir,
        sticker.filePath,
        sticker.mimeType,
        "private, max-age=3600",
      );
    }),
  );

  router.patch(
    "/api/admin/stickers/:id",
    defineEventHandler(async (event) => {
      const session = getAdminSession(event);
      const { id } = await parseParams(event, idParamSchema, "无效的表情包 ID");
      const body = await parseBody(
        event,
        Type.Object({
          meaning: Type.Optional(Type.String({ maxLength: 200 })),
          tags: Type.Optional(Type.Array(Type.String())),
          status: Type.Optional(reviewStatusSchema),
          enabled: Type.Optional(Type.Boolean()),
        }),
      );
      const updated = await berry.store.stickers.update(id, {
        ...body,
        reviewedBy: reviewerName(session),
      });

      if (!updated) {
        throw createError({ statusCode: 404, message: "表情包不存在" });
      }

      return updated;
    }),
  );

  router.delete(
    "/api/admin/stickers/:id",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(event, idParamSchema, "无效的表情包 ID");

      return { deleted: await berry.store.stickers.remove(id) };
    }),
  );

  router.post(
    "/api/admin/stickers/from-asset/:assetId",
    defineEventHandler(async (event) => {
      const session = getAdminSession(event);
      const { assetId } = await parseParams(
        event,
        Type.Object({ assetId: Type.Integer({ minimum: 1 }) }),
        "无效的附件 ID",
      );
      const asset = await berry.store.assets.get(assetId);

      if (asset?.kind !== "image" || !asset.filePath || !asset.sha256) {
        throw createError({
          statusCode: 404,
          message: "未找到已缓存的图片附件",
        });
      }

      const { record, created } = await berry.store.stickers.collectIfAbsent({
        sha256: asset.sha256,
        filePath: asset.filePath,
        mimeType: asset.mimeType || "image/png",
        meaning: (asset.transcript || "表情包").slice(0, 180),
        tags: ["表情包"],
        sourceChatKey: asset.chatKey,
        status: "approved",
        enabled: true,
        reviewedBy: reviewerName(session),
      });

      return { ok: true, created, item: record };
    }),
  );

  router.post(
    "/api/admin/stickers/upload",
    defineEventHandler(async (event) => {
      const session = getAdminSession(event);
      const body = await parseBody(
        event,
        Type.Object({
          dataUrl: Type.String({ minLength: 16 }),
          filename: Type.Optional(Type.String({ maxLength: 160 })),
          meaning: Type.Optional(Type.String({ maxLength: 200 })),
          tags: Type.Optional(Type.Array(Type.String())),
          status: Type.Optional(reviewStatusSchema),
          enabled: Type.Optional(Type.Boolean()),
        }),
        "请上传有效的图片文件",
      );

      const base64 = body.dataUrl.includes(",")
        ? body.dataUrl.slice(body.dataUrl.indexOf(",") + 1)
        : body.dataUrl;
      const bytes = Buffer.from(base64, "base64");

      if (bytes.length === 0 || bytes.length > MAX_STICKER_UPLOAD_BYTES) {
        throw createError({
          statusCode: 400,
          message: "图片文件不能为空且不能超过 8 MB",
        });
      }

      const detected = await fileTypeFromBuffer(bytes);

      if (!detected || !ALLOWED_STICKER_MIMES.has(detected.mime)) {
        throw createError({
          statusCode: 400,
          message: "仅支持 PNG、JPG、GIF 或 WebP 格式的图片",
        });
      }

      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const stickerDir = join(berry.store.assetsDir, "stickers");
      const filePath = join(stickerDir, `${sha256}.${detected.ext}`);

      await mkdir(stickerDir, { recursive: true });
      await writeFile(filePath, bytes);

      const fallbackName = body.filename
        ? basename(body.filename, extname(body.filename)).trim()
        : "";
      const meaning = (body.meaning?.trim() || fallbackName || "表情包").slice(
        0,
        180,
      );
      const tags = (body.tags ?? [])
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 8);
      const status = body.status ?? "approved";
      const enabled = body.enabled ?? true;
      const reviewer = status === "approved" ? reviewerName(session) : null;

      const { record, created } = await berry.store.stickers.collectIfAbsent({
        sha256,
        filePath,
        mimeType: detected.mime,
        meaning,
        tags: tags.length > 0 ? tags : ["表情包"],
        sourceChatKey: "manual",
        status,
        enabled,
        reviewedBy: reviewer,
      });

      const item = created
        ? record
        : ((await berry.store.stickers.update(record.id, {
            meaning,
            tags: tags.length > 0 ? tags : record.tags,
            status,
            enabled,
            reviewedBy: reviewer,
          })) ?? record);

      return { ok: true, created, item };
    }),
  );
}
