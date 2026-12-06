import { departmentLabel } from "bitnp-authz";
import { Type } from "typebox";

import type { ModelIds } from "../agent/model-ids.ts";
import type { DirectoryUser } from "../identity/keycloak.ts";
import type { GuildAuditAction } from "../types.ts";
import { errorMessage } from "../utils/time.ts";
import { defineTool } from "./define.ts";
import type { ToolContext } from "./types.ts";

const formatMember = (u: DirectoryUser, ids: ModelIds) => ({
  subject: u.subject,
  name: u.name,
  username: u.username,
  qqBound: Boolean(u.qq),
  userRef: u.qq ? ids.userRef(u.qq) : null,
  admitted: u.permissions.admitted,
  manager: u.permissions.manager,
  systemAdmin: u.permissions.systemAdmin,
  departments: u.permissions.accessDepartments.map((d) => departmentLabel(d)),
  managedDepartments: u.permissions.managedDepartments.map((d) =>
    departmentLabel(d),
  ),
  ...(u.groups.length > 0 ? { groups: u.groups } : {}),
  positions: u.permissions.positions.map((p) => p.label),
});

function requireSubject(ctx: ToolContext): string {
  if (ctx.actor.multiSpeaker) {
    throw new Error(
      "当前批次包含多位发言人，无法合并代理操作公会看板；请单独发一条消息",
    );
  }

  if (!ctx.actor.actorSubject) {
    throw new Error(
      "当前发言人尚未在网协通行证绑定 QQ 号，无法代理查询或操作公会看板",
    );
  }

  return ctx.actor.actorSubject;
}

async function auditWrite<
  R extends { id?: number; title?: string; url?: string },
>(
  ctx: ToolContext,
  action: GuildAuditAction,
  fallbackNodeId: number | null,
  fallbackTitle: string,
  requestPayload: unknown,
  fn: (subject: string) => Promise<R>,
  summarize: (r: R) => unknown = (r) => ({ id: r.id, url: r.url }),
): Promise<R> {
  const actorSubject = requireSubject(ctx);
  const base = {
    chatKey: ctx.actor.chatKey,
    qqUserId: ctx.actor.senderQQ ?? "",
    actorSubject,
    actorName: ctx.actor.actorName ?? actorSubject,
    action,
    requestJson: JSON.stringify(requestPayload),
  };

  try {
    const res = await fn(actorSubject);

    await ctx.services.store.guildAudit.record({
      ...base,
      nodeId: fallbackNodeId ?? res.id ?? null,
      targetTitle: res.title ?? fallbackTitle,
      responseJson: JSON.stringify(summarize(res)),
    });

    return res;
  } catch (error) {
    await ctx.services.store.guildAudit.record({
      ...base,
      nodeId: fallbackNodeId,
      targetTitle: fallbackTitle,
      responseJson: "{}",
      error: errorMessage(error),
    });

    throw error;
  }
}

export const guildReadTool = defineTool({
  name: "guild_read",
  description:
    "查询网协 Keycloak 成员或公会看板：action=resolve_member（按姓名/QQ/u_* 查成员与职务）、list_tree（一次拉完整节点树）、search（关键词搜节点）、get_node（单节点详情）、progress（进展评论与变更）。",
  available: (s) => s.guild.enabled || s.directory.enabled,
  parameters: Type.Object(
    {
      action: Type.Union([
        Type.Literal("resolve_member"),
        Type.Literal("list_tree"),
        Type.Literal("search"),
        Type.Literal("get_node"),
        Type.Literal("progress"),
      ]),
      query: Type.Optional(Type.String()),
      userRef: Type.Optional(Type.String()),
      fresh: Type.Optional(Type.Boolean()),
      rootId: Type.Optional(Type.Integer({ minimum: 1 })),
      maxDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
      nodeId: Type.Optional(Type.Integer({ minimum: 1 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    if (args.action === "resolve_member") {
      if (!ctx.services.directory.enabled) {
        throw new Error("Keycloak Admin API 未配置，无法查询成员身份");
      }

      const opts = args.fresh ? { fresh: true } : undefined;

      if (args.userRef) {
        const u = await ctx.services.directory.byQQ(
          ctx.ids.resolveUser(args.userRef),
          opts,
        );

        return { matches: u ? [formatMember(u, ctx.ids)] : [] };
      }

      const matches = await ctx.services.directory.searchMembers(
        (args.query ?? "").trim(),
        opts,
      );

      return { matches: matches.map((u) => formatMember(u, ctx.ids)) };
    }

    if (!ctx.services.guild.enabled) {
      throw new Error("公会看板 API 当前未配置");
    }

    const subject = requireSubject(ctx);
    const { guild } = ctx.services;

    if (args.action === "list_tree") {
      return guild.listNodeTree(subject, {
        rootId: args.rootId,
        maxDepth: args.maxDepth,
      });
    }

    if (args.action === "search") {
      const nodes = await guild.searchNodes(
        subject,
        args.query ?? "",
        args.limit ?? 100,
      );

      return { count: nodes.length, nodes };
    }

    if (!args.nodeId) {
      throw new Error(`${args.action} 必须提供 nodeId`);
    }

    return args.action === "get_node"
      ? guild.getNode(subject, args.nodeId)
      : guild.listProgress(
          subject,
          args.nodeId,
          Math.min(50, args.limit ?? 20),
        );
  },
});

export const guildWriteTool = defineTool({
  name: "guild_write",
  description:
    "以发言人 Keycloak 身份修改公会看板（仅用于项目/任务树）：action=create_node、update_node、move_node、replace_members（全量替换 leaders/members）、add_comment。",
  available: (s) => s.guild.enabled,
  mutating: true,
  parameters: Type.Object(
    {
      action: Type.Union([
        Type.Literal("create_node"),
        Type.Literal("update_node"),
        Type.Literal("move_node"),
        Type.Literal("replace_members"),
        Type.Literal("add_comment"),
      ]),
      nodeId: Type.Optional(Type.Integer({ minimum: 1 })),
      parentId: Type.Optional(
        Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
      ),
      title: Type.Optional(Type.String({ maxLength: 200 })),
      description: Type.Optional(Type.String()),
      dueAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      tags: Type.Optional(Type.Array(Type.String())),
      completed: Type.Optional(Type.Boolean()),
      leaderSubjects: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      memberSubjects: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      body: Type.Optional(Type.String({ minLength: 1, maxLength: 5000 })),
    },
    { additionalProperties: false },
  ),
  execute: (args, ctx) => {
    const { guild } = ctx.services;

    if (args.action === "create_node") {
      const title = args.title?.trim() ?? "";

      if (!title) {
        throw new Error("create_node 必须提供非空 title");
      }

      const payload = {
        parentId: args.parentId ?? null,
        title,
        description: args.description ?? "",
        dueAt: args.dueAt ?? null,
        tags: args.tags ?? [],
        leaderSubjects: args.leaderSubjects ?? [],
        memberSubjects: args.memberSubjects ?? [],
      };

      return auditWrite(ctx, "create_node", null, title, payload, (s) =>
        guild.createNode(s, payload),
      );
    }

    if (!args.nodeId) {
      throw new Error(`${args.action} 必须提供 nodeId`);
    }

    const nodeId = args.nodeId;

    if (args.action === "update_node") {
      if (args.title === undefined || args.completed === undefined) {
        throw new Error("update_node 必须提供 title 与 completed");
      }

      const payload = {
        title: args.title,
        description: args.description ?? "",
        dueAt: args.dueAt ?? null,
        tags: args.tags ?? [],
        completed: args.completed,
      };

      return auditWrite(
        ctx,
        "update_node",
        nodeId,
        payload.title,
        payload,
        (s) => guild.updateNode(s, nodeId, payload),
      );
    }

    if (args.action === "move_node") {
      if (args.parentId === undefined) {
        throw new Error("move_node 必须提供 parentId（可为 null）");
      }

      return auditWrite(
        ctx,
        "move_node",
        nodeId,
        `#${nodeId}`,
        { nodeId, parentId: args.parentId },
        (s) => guild.moveNode(s, nodeId, args.parentId!),
      );
    }

    if (args.action === "replace_members") {
      if (!args.leaderSubjects?.length) {
        throw new Error("replace_members 必须提供至少 1 个 leaderSubjects");
      }

      const payload = {
        leaders: args.leaderSubjects,
        members: args.memberSubjects ?? [],
      };

      return auditWrite(
        ctx,
        "replace_members",
        nodeId,
        `#${nodeId}`,
        { nodeId, ...payload },
        (s) => guild.replaceMembers(s, nodeId, payload),
      );
    }

    const body = args.body?.trim() ?? "";

    if (!body) {
      throw new Error("add_comment 必须提供非空 body");
    }

    return auditWrite(
      ctx,
      "create_comment",
      nodeId,
      `#${nodeId}`,
      { nodeId, body },
      (s) => guild.addComment(s, nodeId, body),
      (c) => c,
    );
  },
});
