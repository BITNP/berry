import { createHash } from "node:crypto";

import { Type } from "typebox";

import type { BunkoDocumentView } from "../bunko/client.ts";
import { defineTool } from "./define.ts";
import type { ToolContext } from "./types.ts";
import { isAdmin, requireAdmin } from "./types.ts";

const isDocVisible = (ctx: ToolContext, doc: BunkoDocumentView) =>
  isAdmin(ctx.actor) || doc.isPublic
    ? Promise.resolve(true)
    : ctx.actor.role === "guest" || doc.isPrivate
      ? Promise.resolve(false)
      : ctx.services.bunko.canStandardUserRead(doc.id, true);

export const bunkoReadTool = defineTool({
  name: "bunko_read",
  description:
    "查阅 Bunko 知识库：action=list（浏览目录树或按 query 递归搜标题，不传 folderId 为根目录）、read（按 documentId 分段读 Markdown 正文，可选 startLine/endLine）。普通权限仅可见公开或允许全员可读的非私密文档。",
  available: (s) => s.bunko.enabled,
  parameters: Type.Object(
    {
      action: Type.Union([Type.Literal("list"), Type.Literal("read")]),
      folderId: Type.Optional(Type.String()),
      query: Type.Optional(Type.String()),
      recursive: Type.Optional(Type.Boolean()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      documentId: Type.Optional(Type.String({ minLength: 1 })),
      startLine: Type.Optional(Type.Integer({ minimum: 1 })),
      endLine: Type.Optional(Type.Integer({ minimum: 1 })),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    const { bunko, shortlink } = ctx.services;
    const privileged = isAdmin(ctx.actor);

    if (args.action === "read") {
      const docId = args.documentId?.trim() ?? "";

      if (!docId) {
        throw new Error("read 必须提供 documentId");
      }

      if (
        !privileged &&
        !(await bunko.canStandardUserRead(docId, ctx.actor.role !== "guest"))
      ) {
        throw new Error(
          "该 Bunko 文档为私密或受限文档，普通权限仅可查阅公开或允许全员可读的非私密文档",
        );
      }

      const rawUrl = bunko.docUrl(docId);
      const [doc, breadcrumb, content, url] = await Promise.all([
        bunko.getDocument(docId),
        bunko.getBreadcrumb(docId),
        bunko.getContent(docId),
        shortlink.shortenOrFallback(rawUrl),
      ]);
      const lines = content.markdown ? content.markdown.split("\n") : [];
      const start = Math.max(1, args.startLine ?? 1);
      const end = Math.min(
        lines.length,
        Math.max(start, args.endLine ?? start + 199),
        start + 399,
      );

      return {
        id: doc.id,
        title: doc.title,
        url,
        ...(url === rawUrl ? {} : { originalUrl: rawUrl }),
        breadcrumb: breadcrumb.map((c) => c.name),
        isPublic: doc.isPublic,
        isPrivate: doc.isPrivate,
        version: content.version,
        headVersion: content.headVersion,
        materialized: content.materialized,
        stale: content.stale,
        totalLines: lines.length,
        startLine: lines.length > 0 ? start : 0,
        endLine: lines.length > 0 ? end : 0,
        content: lines
          .slice(start - 1, end)
          .map((line, i) => `${start + i}: ${line}`)
          .join("\n"),
      };
    }

    const kw = args.query?.trim().toLowerCase() ?? "";
    const recursive = Boolean(args.recursive) || Boolean(kw);
    const limit = args.limit ?? 50;
    const rootId = args.folderId?.trim() || null;
    const maxFolders = recursive ? 80 : 1;
    const queue: { id: string | null; path: string }[] = [
      { id: rootId, path: "" },
    ];
    const folders: {
      id: string;
      name: string;
      path?: string;
      isPrivate: boolean;
    }[] = [];
    const documents: Record<string, unknown>[] = [];
    let rootMeta: {
      folder: { id: string; name: string; isPrivate: boolean } | null;
      breadcrumb: string[];
    } | null = null;
    let scanned = 0;

    while (
      queue.length > 0 &&
      scanned < maxFolders &&
      documents.length < limit
    ) {
      const batch = queue.splice(0, Math.min(6, maxFolders - scanned));

      scanned += batch.length;
      const results = await Promise.all(
        batch.map(async (item) => ({
          item,
          listing: await bunko.listTree(item.id),
        })),
      );

      for (const { item, listing } of results) {
        const isRoot = item.id === rootId;

        if (!privileged && listing.folder?.isPrivate) {
          if (isRoot && rootId !== null) {
            throw new Error("该目录为私密目录，普通权限无权访问");
          }

          continue;
        }

        if (!privileged && isRoot && rootId) {
          const ancestors = listing.breadcrumb
            .map((c) => c.id)
            .filter((id): id is string => Boolean(id) && id !== rootId);
          const parents = await Promise.all(
            ancestors.map((id) => bunko.listTree(id)),
          );

          if (parents.some((p) => p.folder?.isPrivate)) {
            throw new Error("该目录位于私密目录树下，普通权限无权访问");
          }
        }

        if (isRoot && !recursive) {
          rootMeta = {
            folder: listing.folder
              ? {
                  id: listing.folder.id,
                  name: listing.folder.name,
                  isPrivate: listing.folder.isPrivate,
                }
              : null,
            breadcrumb: listing.breadcrumb.map((c) => c.name),
          };
        }

        const currentPath =
          item.path ||
          listing.breadcrumb
            .filter((c) => c.id !== null)
            .map((c) => c.name)
            .join("/");

        for (const f of listing.folders) {
          if (!privileged && f.isPrivate) {
            continue;
          }

          const nextPath = currentPath ? `${currentPath}/${f.name}` : f.name;

          if (!kw || f.name.toLowerCase().includes(kw)) {
            folders.push({
              id: f.id,
              name: f.name,
              ...(recursive ? { path: nextPath } : {}),
              isPrivate: f.isPrivate,
            });
          }

          if (recursive) {
            queue.push({ id: f.id, path: nextPath });
          }
        }

        const matched = listing.documents.filter(
          (d) => !kw || d.title.toLowerCase().includes(kw),
        );
        const visible = await Promise.all(
          matched.map((d) => isDocVisible(ctx, d)),
        );

        for (const [i, d] of matched.entries()) {
          if (documents.length >= limit) {
            break;
          }

          if (!visible[i]) {
            continue;
          }

          documents.push({
            id: d.id,
            title: d.title,
            ...(recursive
              ? { folderPath: currentPath || "/" }
              : { isPrivate: d.isPrivate }),
            folderId: d.folderId,
            isPublic: d.isPublic,
            version: d.version,
            updatedAt: d.updatedAt,
            url: bunko.docUrl(d.id),
          });
        }
      }
    }

    return recursive
      ? { query: kw || null, folders: folders.slice(0, limit), documents }
      : {
          folder: rootMeta?.folder ?? null,
          breadcrumb: rootMeta?.breadcrumb ?? [],
          folders,
          documents,
        };
  },
});

export const bunkoWriteTool = defineTool({
  name: "bunko_write",
  description:
    "仅管理员可用：写入 Bunko 云文档（标准 GFM Markdown <=128 KiB，禁止原始 HTML/图片/公式）：action=create（新建文档，先 bunko_read(list) 选目录）、append（幂等追加）、delete（移入回收站）。",
  available: (s) => s.bunko.enabled,
  mutating: true,
  guard: requireAdmin("操作 Bunko 云文档"),
  parameters: Type.Object(
    {
      action: Type.Union([
        Type.Literal("create"),
        Type.Literal("append"),
        Type.Literal("delete"),
      ]),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      folderId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      documentId: Type.Optional(Type.String({ minLength: 1 })),
      markdown: Type.Optional(Type.String()),
      idempotencyKey: Type.Optional(
        Type.String({ minLength: 1, maxLength: 128 }),
      ),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    const { bunko, shortlink } = ctx.services;

    if (args.action === "create") {
      if (!args.title?.trim()) {
        throw new Error("create 必须提供 title");
      }

      const defaultFolder =
        ctx.services.getSettings().bunko.autoRecordFolderId || undefined;
      const doc = await bunko.createDocument({
        title: args.title,
        folderId: args.folderId === undefined ? defaultFolder : args.folderId,
        markdown: args.markdown,
      });
      const rawUrl = bunko.docUrl(doc.id);
      const url = await shortlink.shortenOrFallback(rawUrl);

      return {
        mutated: true,
        document: {
          id: doc.id,
          title: doc.title,
          folderId: doc.folderId,
          version: doc.version,
          url,
          ...(url === rawUrl ? {} : { originalUrl: rawUrl }),
        },
      };
    }

    const docId = args.documentId?.trim() ?? "";

    if (!docId) {
      throw new Error(`${args.action} 必须提供 documentId`);
    }

    if (args.action === "delete") {
      return {
        mutated: true,
        documentId: docId,
        ...(await bunko.deleteDocument(docId)),
      };
    }

    if (!args.markdown?.trim()) {
      throw new Error("append 必须提供非空 markdown");
    }

    const key =
      args.idempotencyKey?.trim() ||
      `berry:${ctx.actor.triggerMessageId ?? "cmd"}:${createHash("sha256")
        .update(`${docId}\0${args.markdown}`)
        .digest("hex")
        .slice(0, 32)}`;
    const rawUrl = bunko.docUrl(docId);
    const [res, url] = await Promise.all([
      bunko.appendContent(docId, args.markdown, key),
      shortlink.shortenOrFallback(rawUrl),
    ]);

    return {
      mutated: true,
      documentId: docId,
      version: res.version,
      url,
      ...(url === rawUrl ? {} : { originalUrl: rawUrl }),
    };
  },
});
