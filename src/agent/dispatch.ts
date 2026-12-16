import type { Static } from "typebox";
import { Type } from "typebox";

import { resolveReactionEmojiId } from "../gateway/qface.ts";
import type { AccessRole } from "../identity/permissions.ts";
import type { Store } from "../store/index.ts";
import type {
  ChatKey,
  MessageRecord,
  OneBotSegment,
  OutputUnit,
  UnifiedInput,
} from "../types.ts";
import { Logger } from "../utils/logger.ts";
import { errorMessage } from "../utils/time.ts";
import type { ModelIds } from "./model-ids.ts";

const logger = new Logger("agent:dispatch");
const INLINE_MENTION_RE =
  /@([^\s@()（）]{1,40})\s*[（(](u_[a-z0-9_]+)[)）]|@(u_[a-z0-9_]+)\b/g;
const LEAD_PUNCT_RE = /^[\s,，.。!！?？:：;；、)）\]】]/;
const optStr = () => Type.Optional(Type.String({ minLength: 1 }));

export const outputUnitSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("qq_reply"),
      text: Type.String({ minLength: 1 }),
      mentionUserRefs: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), { maxItems: 10 }),
      ),
      quoteMessageId: Type.Optional(Type.String()),
      targetRef: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("qq_forward"),
      title: Type.String({ minLength: 1 }),
      items: Type.Array(
        Type.Object(
          { text: Type.String({ minLength: 1 }) },
          { additionalProperties: false },
        ),
        { minItems: 1 },
      ),
      targetRef: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("qq_reaction"),
      messageId: Type.String({ minLength: 1 }),
      emojiId: Type.String({ minLength: 1 }),
      remove: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("qq_poke"), userRef: optStr(), targetRef: optStr() },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("qq_image"),
      stickerId: Type.Integer({ minimum: 1 }),
      quoteMessageId: optStr(),
      targetRef: optStr(),
    },
    { additionalProperties: false },
  ),
]);

export type RawOutputUnit = Static<typeof outputUnitSchema>;
export const agentOutputSchema = Type.Object(
  { units: Type.Array(outputUnitSchema) },
  { additionalProperties: false },
);

export interface PlannedOutput {
  dispatches: { targetChatKey: ChatKey; unit: OutputUnit }[];
  retryIssue: string | null;
  errors: string[];
}

function pushText(segments: OneBotSegment[], text: string): void {
  if (!text) {
    return;
  }

  const prev = segments.at(-1);

  if (prev?.type === "text") {
    prev.data.text = `${String(prev.data.text ?? "")}${text}`;
  } else {
    segments.push({ type: "text", data: { text } });
  }
}

const segmentsToPlain = (segments: readonly OneBotSegment[]): string =>
  segments
    .map((s) =>
      s.type === "text"
        ? String(s.data.text ?? "")
        : s.type === "at"
          ? `@${String(s.data.name ?? "").trim() || String(s.data.qq ?? "")}`
          : "",
    )
    .join("");

function buildReplyContent(opts: {
  text: string;
  mentionUserRefs?: readonly string[];
  isGroup: boolean;
  ids: ModelIds;
  botQQ: string;
  userNames?: ReadonlyMap<string, string>;
  errors: string[];
}): { text: string; segments?: OneBotSegment[] } {
  const { text, mentionUserRefs, isGroup, ids, botQQ, userNames, errors } =
    opts;

  if (!isGroup) {
    return {
      text: text.replaceAll(
        INLINE_MENTION_RE,
        (full, inlineName?: string, ref1?: string, ref2?: string) => {
          try {
            const qq = ids.resolveUser(ref1 ?? ref2 ?? "");

            return `@${userNames?.get(qq) || inlineName?.trim() || qq}`;
          } catch {
            return inlineName?.trim() ? `@${inlineName.trim()}` : full;
          }
        },
      ),
    };
  }

  const body: OneBotSegment[] = [];
  const seen = new Set<string>();
  let hasAt = false;
  let lastIndex = 0;

  for (const m of text.matchAll(INLINE_MENTION_RE)) {
    const idx = m.index ?? 0;

    pushText(body, text.slice(lastIndex, idx));
    const inlineName = m[1]?.trim() ?? "";
    const nextChar = text.slice(idx + m[0].length, idx + m[0].length + 1);
    let qq: string | null = null;

    try {
      qq = ids.resolveUser(m[2] ?? m[3] ?? "");
    } catch {
      qq = null;
    }

    if (qq && qq !== botQQ) {
      const name = userNames?.get(qq) || inlineName;

      body.push({ type: "at", data: { qq, ...(name ? { name } : {}) } });
      seen.add(qq);
      hasAt = true;
      if (nextChar && !LEAD_PUNCT_RE.test(nextChar)) {
        pushText(body, " ");
      }
    } else {
      pushText(body, inlineName ? `@${inlineName}` : m[0]);
    }

    lastIndex = idx + m[0].length;
  }

  pushText(body, text.slice(lastIndex));

  const prepend: { qq: string; name?: string }[] = [];

  for (const rawRef of mentionUserRefs ?? []) {
    const ref = rawRef.trim();

    if (!ref) {
      continue;
    }

    try {
      const qq = ids.resolveUser(ref);

      if ((botQQ && qq === botQQ) || seen.has(qq)) {
        continue;
      }

      seen.add(qq);
      const name = userNames?.get(qq);

      prepend.push({ qq, ...(name ? { name } : {}) });
    } catch {
      logger.warn("Ignored unresolvable mentionUserRef on qq_reply", { ref });
      errors.push(`无法解析 @ 提及目标句柄 ${ref}`);
    }
  }

  if (prepend.length === 0) {
    return hasAt
      ? { text: segmentsToPlain(body), segments: body }
      : { text: segmentsToPlain(body) };
  }

  if (body[0]?.type === "text") {
    let lead = String(body[0].data.text ?? "");

    for (const m of prepend) {
      if (m.name && lead.startsWith(`@${m.name}`)) {
        lead = lead.slice(m.name.length + 1).replace(/^\s+/, "");
      }
    }

    if (lead) {
      body[0].data.text = lead;
    } else {
      body.shift();
    }
  }

  const finalSegments: OneBotSegment[] = [];

  for (const m of prepend) {
    if (finalSegments.length > 0) {
      pushText(finalSegments, " ");
    }

    finalSegments.push({
      type: "at",
      data: { qq: m.qq, ...(m.name ? { name: m.name } : {}) },
    });
  }

  const firstText =
    body[0]?.type === "text" ? String(body[0].data.text ?? "") : "";

  if (body.length > 0 && (!firstText || !LEAD_PUNCT_RE.test(firstText))) {
    pushText(finalSegments, " ");
  }

  for (const seg of body) {
    if (seg.type === "text") {
      pushText(finalSegments, String(seg.data.text ?? ""));
    } else {
      finalSegments.push(seg);
    }
  }

  return {
    text: segmentsToPlain(finalSegments).trim(),
    segments: finalSegments,
  };
}

export function computeReplyPaceDelayMs(
  text: string,
  minMs: number,
  maxMs: number,
  randomValue = Math.random(),
): number {
  const low = Math.max(0, Math.round(minMs));
  const high = Math.max(low, Math.round(maxMs));

  if (high === 0) {
    return 0;
  }

  const base = low + (high - low) * Math.min(1, text.trim().length / 45);
  const jitter = (randomValue - 0.5) * 0.3 * (high - low);

  return Math.max(low, Math.min(high, Math.round(base + jitter)));
}

export async function planOutputUnits(
  rawUnits: readonly RawOutputUnit[],
  ctx: {
    store: Store;
    ids: ModelIds;
    input: UnifiedInput;
    requestMessages: readonly MessageRecord[];
    speakerQQ: string | null;
    role: AccessRole;
    botQQ: string;
    isGroupAllowed: (groupId: string) => boolean;
    userNames?: ReadonlyMap<string, string>;
  },
): Promise<PlannedOutput> {
  const {
    store,
    ids,
    input,
    requestMessages,
    speakerQQ,
    role,
    botQQ,
    isGroupAllowed,
    userNames,
  } = ctx;
  const dispatches: { targetChatKey: ChatKey; unit: OutputUnit }[] = [];
  const errors: string[] = [];
  const unauthorized: string[] = [];
  const unresolvable: string[] = [];
  const disallowedGroups: string[] = [];
  const missingStickers: number[] = [];

  const stickerIds = rawUnits
    .filter(
      (u): u is Extract<RawOutputUnit, { kind: "qq_image" }> =>
        u.kind === "qq_image",
    )
    .map((u) => u.stickerId);
  const stickerMap =
    stickerIds.length > 0
      ? await store.stickers.getMany(stickerIds)
      : new Map();

  const isAuth = (chatKey: ChatKey): boolean =>
    chatKey === input.chatKey || role === "admin";

  function resolveTarget(targetRef?: string): ChatKey | null {
    const raw = targetRef?.trim();

    if (!raw) {
      return input.chatKey;
    }

    let key: ChatKey;

    try {
      key = ids.resolveTargetChatKey(raw);
    } catch {
      unresolvable.push(raw);
      errors.push(`无法解析投递目标句柄 ${raw}`);

      return null;
    }

    if (!isAuth(key)) {
      unauthorized.push(raw);
      logger.warn("Blocked unauthorized cross-chat dispatch", {
        fromChatKey: input.chatKey,
        targetChatKey: key,
        speakerQQ,
      });
      errors.push("仅管理员或网协管理层可跨会话发送消息，已拦截该目标投递");

      return null;
    }

    if (
      key.startsWith("group:") &&
      !isGroupAllowed(key.slice("group:".length))
    ) {
      disallowedGroups.push(raw);
      errors.push(`目标群 ${raw} 不在允许群聊白名单内`);

      return null;
    }

    return key;
  }

  function resolveMsg(ref: string): { rawId: string; chatKey: ChatKey } | null {
    try {
      const meta = ids.resolveMessageMeta(ref);
      const chatKey = meta.chatKey ?? input.chatKey;

      if (!isAuth(chatKey)) {
        unauthorized.push(ref);

        return null;
      }

      return { rawId: meta.rawId, chatKey };
    } catch {
      return requestMessages.some((m) => m.onebotMessageId === ref)
        ? { rawId: ref, chatKey: input.chatKey }
        : null;
    }
  }

  function sameChatQuote(
    quoteRef: string | undefined,
    target: ChatKey,
  ): string | undefined {
    const r = quoteRef ? resolveMsg(quoteRef) : null;

    return r?.chatKey === target ? r.rawId : undefined;
  }

  const observedReactionsByChat = new Map<ChatKey, Set<string>>();

  for (const unit of rawUnits) {
    if (unit.kind === "qq_reaction") {
      const r = resolveMsg(unit.messageId);

      if (!r) {
        continue;
      }

      if (r.chatKey.startsWith("private:")) {
        errors.push("QQ 表情回应仅支持群聊消息，已忽略私聊贴表情");

        continue;
      }

      let allowedIds = observedReactionsByChat.get(r.chatKey);

      if (!allowedIds) {
        allowedIds = await ctx.store.reactions.observedEmojiIds(r.chatKey);
        observedReactionsByChat.set(r.chatKey, allowedIds);
      }

      try {
        dispatches.push({
          targetChatKey: r.chatKey,
          unit: {
            kind: "qq_reaction",
            messageId: r.rawId,
            emojiId: resolveReactionEmojiId(unit.emojiId, { allowedIds }),
            ...(unit.remove ? { remove: true } : {}),
          },
        });
      } catch (error) {
        errors.push(errorMessage(error));
      }

      continue;
    }

    const targetChatKey = resolveTarget(unit.targetRef);

    if (unit.kind === "qq_image") {
      const sticker = stickerMap.get(unit.stickerId);

      if (sticker?.status !== "approved" || !sticker.enabled) {
        missingStickers.push(unit.stickerId);
        errors.push(`表情包 #${unit.stickerId} 不存在或未启用`);

        continue;
      }

      if (targetChatKey) {
        const quoteMessageId = sameChatQuote(
          unit.quoteMessageId,
          targetChatKey,
        );

        dispatches.push({
          targetChatKey,
          unit: {
            kind: "qq_image",
            stickerId: sticker.id,
            isSticker: true,
            filePath: sticker.filePath,
            summary:
              sticker.tags[0] || sticker.meaning.slice(0, 12) || "表情包",
            ...(quoteMessageId ? { quoteMessageId } : {}),
          },
        });
      }

      continue;
    }

    if (!targetChatKey) {
      continue;
    }

    if (unit.kind === "qq_forward") {
      dispatches.push({
        targetChatKey,
        unit: { kind: "qq_forward", title: unit.title, items: unit.items },
      });
    } else if (unit.kind === "qq_poke") {
      let userId: string | null = null;

      if (unit.userRef?.trim()) {
        try {
          userId = ids.resolveUser(unit.userRef);
        } catch {
          errors.push(`无法解析戳一戳目标句柄 ${unit.userRef}`);

          continue;
        }
      } else if (targetChatKey.startsWith("private:")) {
        userId = targetChatKey.slice("private:".length);
      } else {
        userId = speakerQQ;
      }

      if (!userId) {
        errors.push("群聊多人批次发送 qq_poke 时必须明确指定 userRef");
      } else if (botQQ && userId === botQQ) {
        errors.push("不能对自己发送戳一戳，已忽略");
      } else {
        dispatches.push({ targetChatKey, unit: { kind: "qq_poke", userId } });
      }
    } else {
      const quoteMessageId = sameChatQuote(unit.quoteMessageId, targetChatKey);
      const reply = buildReplyContent({
        text: unit.text,
        mentionUserRefs: unit.mentionUserRefs,
        isGroup: targetChatKey.startsWith("group:"),
        ids,
        botQQ,
        userNames,
        errors,
      });

      dispatches.push({
        targetChatKey,
        unit: {
          kind: "qq_reply",
          text: reply.text,
          ...(reply.segments ? { segments: reply.segments } : {}),
          ...(quoteMessageId ? { quoteMessageId } : {}),
        },
      });
    }
  }

  const retryIssues = [
    unauthorized.length > 0 &&
      `当前权限为 ${role}（非管理员），无权跨会话发送（已拦截 ${[...new Set(unauthorized)].join("、")}）；请移除跨会话单元并如实拒绝`,
    unresolvable.length > 0 &&
      `投递目标句柄 ${[...new Set(unresolvable)].join("、")} 无效；请先查有效句柄或移除该单元`,
    disallowedGroups.length > 0 &&
      `目标群 ${[...new Set(disallowedGroups)].join("、")} 不在白名单内，请移除该跨群单元`,
    missingStickers.length > 0 &&
      `表情包 ${[...new Set(missingStickers)].map((id) => `#${id}`).join("、")} 不存在或未启用，请先调 search_stickers`,
  ].filter((s): s is string => Boolean(s));

  return {
    dispatches,
    retryIssue: retryIssues.length > 0 ? retryIssues.join("；") : null,
    errors,
  };
}
