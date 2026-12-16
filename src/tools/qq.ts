import { departmentLabel } from "bitnp-authz";
import { Type } from "typebox";

import { searchQFaceCatalog } from "../gateway/qface.ts";
import { resolveAuthorizedChat } from "./chat.ts";
import { defineTool } from "./define.ts";
import { isAdmin } from "./types.ts";

const paginate = <T>(items: readonly T[], page: number, pageSize: number) => ({
  total: items.length,
  page,
  items: items.slice((page - 1) * pageSize, page * pageSize),
});

export const qqDirectoryTool = defineTool({
  name: "qq_directory",
  description:
    "查询 QQ 群列表（groups）、指定群成员（members，可按 role 过滤且传 includeIdentity=true 批量联查 Keycloak 姓名与职务）、好友列表（friends）或跨来源查找联系人（users），返回 g_*/u_* 句柄。",
  available: (s) => s.gateway.configured || s.directory.enabled,
  parameters: Type.Object(
    {
      scope: Type.Union([
        Type.Literal("groups"),
        Type.Literal("members"),
        Type.Literal("friends"),
        Type.Literal("users"),
      ]),
      groupRef: Type.Optional(Type.String()),
      query: Type.Optional(Type.String()),
      role: Type.Optional(
        Type.Union([
          Type.Literal("owner"),
          Type.Literal("admin"),
          Type.Literal("member"),
        ]),
      ),
      includeIdentity: Type.Optional(Type.Boolean()),
      page: Type.Optional(Type.Integer({ minimum: 1 })),
      pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    const { gateway, directory } = ctx.services;
    const { ids } = ctx;
    const page = args.page ?? 1;
    const pageSize = args.pageSize ?? 30;
    const rawQuery = args.query?.trim() ?? "";
    const kw = rawQuery.toLowerCase();

    if (args.scope === "users") {
      if (!isAdmin(ctx.actor)) {
        throw new Error("仅管理员或网协管理层可跨来源检索联系人");
      }

      if (!rawQuery) {
        throw new Error("请提供姓名、昵称、群名片或 QQ 号作为 query");
      }

      const byQQ = new Map<
        string,
        {
          userRef: string;
          name: string;
          sources: Set<string>;
          positions?: string[];
          groups: string[];
        }
      >();

      function add(
        qq: string,
        name: string,
        source: string,
        extra?: { positions?: string[]; groupName?: string },
      ) {
        const clean = qq.trim();

        if (!clean) {
          return;
        }

        const cur = byQQ.get(clean);

        if (cur) {
          cur.sources.add(source);
          if (extra?.positions?.length && !cur.positions?.length) {
            cur.positions = extra.positions;
          }

          if (extra?.groupName && !cur.groups.includes(extra.groupName)) {
            cur.groups.push(extra.groupName);
          }
        } else {
          byQQ.set(clean, {
            userRef: ids.userRef(clean),
            name: name.trim() || clean,
            sources: new Set([source]),
            ...(extra?.positions?.length ? { positions: extra.positions } : {}),
            groups: extra?.groupName ? [extra.groupName] : [],
          });
        }
      }

      const [kcMatches, friends] = await Promise.all([
        directory.enabled
          ? directory.searchMembers(rawQuery).catch(() => [])
          : Promise.resolve([]),
        gateway.configured
          ? gateway.getFriendList().catch(() => [])
          : Promise.resolve([]),
      ]);

      for (const u of kcMatches) {
        if (u.qq) {
          add(u.qq, u.name, "keycloak", {
            positions: u.permissions.positions.map((p) => p.label),
          });
        }
      }

      for (const f of friends) {
        const qq = String(f.user_id);

        if (
          `${f.remark || ""} ${f.nickname} ${qq}`.toLowerCase().includes(kw)
        ) {
          add(qq, f.remark || f.nickname, "friend");
        }
      }

      if (gateway.configured) {
        const groups = args.groupRef
          ? [
              (() => {
                const r = resolveAuthorizedChat(ctx, args.groupRef);

                if (r.kind !== "group") {
                  throw new Error("groupRef 必须指向 QQ 群");
                }

                return { group_id: Number(r.chatId), group_name: "" };
              })(),
            ]
          : byQQ.size === 0
            ? await gateway.getGroupList().catch(() => [])
            : [];

        const scanned = await Promise.all(
          groups.map(async (g) => ({
            g,
            members: await gateway
              .getGroupMemberList(String(g.group_id))
              .catch(() => []),
          })),
        );

        for (const { g, members } of scanned) {
          for (const m of members) {
            const qq = String(m.user_id);

            if (
              `${m.card || ""} ${m.nickname} ${qq}`.toLowerCase().includes(kw)
            ) {
              add(qq, m.card?.trim() || m.nickname, "group_member", {
                groupName: g.group_name || undefined,
              });
            }
          }
        }
      }

      return paginate(
        [...byQQ.values()].map((e) => ({
          userRef: e.userRef,
          name: e.name,
          sources: [...e.sources],
          ...(e.positions ? { positions: e.positions } : {}),
          ...(e.groups.length > 0 ? { sharedGroups: e.groups } : {}),
        })),
        page,
        pageSize,
      );
    }

    if (!gateway.configured) {
      throw new Error("message-gateway 未配置，无法查询 QQ 通讯录");
    }

    if (args.scope === "groups") {
      if (!isAdmin(ctx.actor)) {
        throw new Error("仅管理员或网协管理层可查询机器人所在的 QQ 群列表");
      }

      const filtered = (await gateway.getGroupList()).filter(
        (g) => !kw || g.group_name.toLowerCase().includes(kw),
      );

      return paginate(
        filtered.map((g) => ({
          groupRef: ids.groupRef(String(g.group_id)),
          name: g.group_name,
          memberCount: g.member_count ?? null,
        })),
        page,
        pageSize,
      );
    }

    if (args.scope === "friends") {
      if (!isAdmin(ctx.actor)) {
        throw new Error("仅管理员或网协管理层可查询机器人好友列表");
      }

      const filtered = (await gateway.getFriendList()).filter(
        (f) =>
          !kw || `${f.remark || ""} ${f.nickname}`.toLowerCase().includes(kw),
      );

      return paginate(
        filtered.map((f) => ({
          userRef: ids.userRef(String(f.user_id)),
          nickname: f.remark || f.nickname,
        })),
        page,
        pageSize,
      );
    }

    const resolved = resolveAuthorizedChat(ctx, args.groupRef);

    if (resolved.kind !== "group") {
      throw new Error("查询群成员需要提供 groupRef 或在群聊内调用");
    }

    const filtered = (await gateway.getGroupMemberList(resolved.chatId)).filter(
      (m) =>
        (!args.role || (m.role ?? "member") === args.role) &&
        (!kw ||
          `${m.card || ""} ${m.nickname} ${m.role || ""}`
            .toLowerCase()
            .includes(kw)),
    );
    const paged = paginate(filtered, page, pageSize);
    const identities =
      args.includeIdentity && directory.enabled
        ? await Promise.all(
            paged.items.map((m) =>
              directory.byQQ(String(m.user_id)).catch(() => null),
            ),
          )
        : null;

    return {
      total: paged.total,
      page: paged.page,
      items: paged.items.map((m, i) => {
        const kc = identities?.[i];

        return {
          userRef: ids.userRef(String(m.user_id)),
          name: m.card?.trim() || m.nickname,
          role: m.role ?? "member",
          ...(identities
            ? {
                keycloak: kc
                  ? {
                      name: kc.name,
                      admitted: kc.permissions.admitted,
                      manager: kc.permissions.manager,
                      departments: kc.permissions.accessDepartments.map((d) =>
                        departmentLabel(d),
                      ),
                      positions: kc.permissions.positions.map((p) => p.label),
                    }
                  : null,
              }
            : {}),
        };
      }),
    };
  },
});

export const searchQqEmojisTool = defineTool({
  name: "search_qq_emojis",
  description:
    '检索 380+ QQNT 官方表情及常用 Unicode 回应 Emoji。查到后在最终回复 JSON 的 units 中使用 kind="qq_reaction"。',
  parameters: Type.Object(
    {
      query: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    const allowedIds = await ctx.services.store.reactions.observedEmojiIds(
      ctx.actor.chatKey,
    );

    return searchQFaceCatalog(args.query ?? "", args.limit ?? 30, {
      allowedIds,
    });
  },
});

export const recallMessageTool = defineTool({
  name: "recall_message",
  description:
    "撤回 QQ 消息：传 messageRef 撤回指定消息，省略则撤回目标会话树莓娘最近一条消息。撤回他人消息或跨会话撤回仅管理员可用。",
  available: (s) => s.gateway.configured,
  mutating: true,
  parameters: Type.Object(
    {
      messageRef: Type.Optional(Type.String({ minLength: 1 })),
      targetRef: Type.Optional(Type.String({ minLength: 1 })),
    },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => {
    const { store, gateway } = ctx.services;
    const admin = isAdmin(ctx.actor);
    let target = null;

    if (args.messageRef?.trim()) {
      const meta = ctx.ids.resolveMessageMeta(args.messageRef.trim());
      const chatKey = meta.chatKey ?? ctx.actor.chatKey;

      if (chatKey !== ctx.actor.chatKey && !admin) {
        throw new Error("仅管理员或网协管理层可跨会话撤回消息");
      }

      target = await store.messages.findByOnebotId(chatKey, meta.rawId);
      if (!target) {
        throw new Error(`未找到消息 ${args.messageRef}`);
      }
    } else {
      const chat = resolveAuthorizedChat(ctx, args.targetRef);

      target =
        (await store.messages.recent(chat.targetChatKey, 30)).findLast(
          (m) => m.isBot && m.recalledAt === null,
        ) ?? null;
      if (!target) {
        throw new Error("近期没有可撤回的树莓娘消息");
      }
    }

    if (target.chatKey !== ctx.actor.chatKey && !admin) {
      throw new Error("仅管理员或网协管理层可跨会话撤回消息");
    }

    if (!target.isBot) {
      if (!admin) {
        throw new Error("仅管理员或网协管理层可要求撤回他人的消息");
      }

      if (target.kind !== "group") {
        throw new Error("私聊无法撤回对方发送的消息");
      }
    }

    const messageRef = ctx.ids.messageRef(
      target.onebotMessageId,
      target.chatKey,
    );

    if (target.recalledAt !== null) {
      return { ok: true, alreadyRecalled: true, messageRef };
    }

    await gateway.recallMessage(target.onebotMessageId);
    await store.messages.markRecalled(
      target.chatKey,
      target.onebotMessageId,
      Date.now(),
    );

    return {
      ok: true,
      recalled: true,
      isBotMessage: target.isBot,
      messageRef,
      preview: target.text.slice(0, 80),
    };
  },
});

export const shortenUrlTool = defineTool({
  name: "shorten_url",
  description: "通过 BITNP 短链服务（p.bitnp.net）缩短较长的 http/https 链接。",
  available: (s) => s.shortlink.enabled,
  parameters: Type.Object(
    { url: Type.String({ minLength: 1, maxLength: 2048 }) },
    { additionalProperties: false },
  ),
  execute: async (args, ctx) => ({
    originalUrl: args.url.trim(),
    shortUrl: await ctx.services.shortlink.shorten(args.url),
  }),
});
