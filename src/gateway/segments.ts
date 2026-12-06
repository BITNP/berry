import type { ModelIds } from "../agent/model-ids.ts";
import type { MessageRecord, OneBotSegment } from "../types.ts";
import { qfaceName } from "./qface.ts";

export interface ExtractedAttachment {
  kind: "image" | "audio" | "forward" | "file";
  rawUrl: string;
  name: string;
  isSticker?: boolean;
  embeddedForward?: unknown[];
}

export interface ParsedSegments {
  segments: OneBotSegment[];
  text: string;
  replyToMessageId: string | null;
  mentionedBot: boolean;
  attachments: ExtractedAttachment[];
}

export interface MessageMentions {
  mentionedBot: boolean;
  mentionedAll: boolean;
  mentionedUsers: { qq: string; userRef?: string; name?: string }[];
}

const CQ_PATTERN = /\[CQ:([\w.-]+)(?:,([^\]]*))?\]/g;
const HTTP_URL_RE = /^https?:\/\//i;
const DIGITS_RE = /^\d+$/;
const PLACEHOLDER_SENDER_NAMES = new Set(["临时会话"]);

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

const unescapeCQ = (value: string): string =>
  value
    .replaceAll("&#44;", ",")
    .replaceAll("&#91;", "[")
    .replaceAll("&#93;", "]")
    .replaceAll("&amp;", "&");

export function cleanOneBotName(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";

  return !trimmed || PLACEHOLDER_SENDER_NAMES.has(trimmed) ? null : trimmed;
}

export function cleanMentionName(raw: unknown, qq?: string): string {
  const cleaned = cleanOneBotName(
    String(raw ?? "")
      .trim()
      .replace(/^@+/, ""),
  );

  return cleaned && cleaned !== qq ? cleaned : "";
}

function formatContactCard(
  kind: "user" | "group",
  rawId: string,
  name: string,
  tag: string,
  ids?: ModelIds,
): string {
  const ref =
    ids && rawId
      ? kind === "group"
        ? ids.groupRef(rawId)
        : ids.userRef(rawId)
      : "";
  const detail = name && ref ? `${name} (${ref})` : ref || name;

  return detail ? `[${tag}: ${detail}]` : `[${tag}]`;
}

function summarizeJsonCard(rawData: unknown, ids?: ModelIds): string {
  if (typeof rawData !== "string" || !rawData.trim()) {
    return "[卡片消息]";
  }

  try {
    const doc = JSON.parse(rawData) as Record<string, unknown>;
    const prompt = str(doc.prompt);
    const meta =
      doc.meta && typeof doc.meta === "object"
        ? (doc.meta as Record<string, unknown>)
        : null;
    const metaValues = meta
      ? Object.values(meta).filter(
          (v): v is Record<string, unknown> =>
            Boolean(v) && typeof v === "object",
        )
      : [];

    const contactObj =
      (meta?.contact && typeof meta.contact === "object"
        ? (meta.contact as Record<string, unknown>)
        : null) ??
      metaValues.find((inner) =>
        (str(inner.jumpUrl) || str(inner.qqdocurl)).startsWith(
          "mqqapi://card/show_pslcard",
        ),
      ) ??
      null;

    const app = str(doc.app);

    if (
      contactObj ||
      str(doc.view) === "contact" ||
      app === "com.tencent.contact.lua" ||
      app === "com.tencent.troopsharecard"
    ) {
      const inner = contactObj ?? {};
      const jumpUrl = str(inner.jumpUrl) || str(inner.qqdocurl);
      let urlUin = "";
      let urlGroupCode = "";
      let urlCardType = "";

      if (jumpUrl && URL.canParse(jumpUrl)) {
        const sp = new URL(jumpUrl).searchParams;

        urlUin = sp.get("uin")?.trim() ?? "";
        urlGroupCode = sp.get("group_code")?.trim() ?? "";
        urlCardType = sp.get("card_type")?.trim() ?? "";
      }

      const rawTag = str(inner.tag);
      const kind: "user" | "group" =
        urlCardType === "group" ||
        Boolean(urlGroupCode) ||
        app === "com.tencent.troopsharecard" ||
        rawTag.includes("群") ||
        prompt.includes("群")
          ? "group"
          : "user";
      const rawId = DIGITS_RE.test(urlGroupCode)
        ? urlGroupCode
        : DIGITS_RE.test(urlUin)
          ? urlUin
          : (str(inner.contact).match(/\d{5,}/)?.[0] ?? "");
      const name =
        str(inner.nickname) ||
        str(inner.title) ||
        prompt.replace(/^\[?推荐(?:联系人|好友|群聊)\]?[：:]\s*/, "").trim();

      return formatContactCard(
        kind,
        rawId,
        name,
        rawTag || (kind === "group" ? "推荐群聊" : "推荐好友"),
        ids,
      );
    }

    for (const inner of metaValues) {
      const rawLink = str(inner.qqdocurl) || str(inner.jumpUrl);
      const parts = [
        str(inner.title),
        str(inner.desc),
        HTTP_URL_RE.test(rawLink) ? rawLink : "",
      ].filter(Boolean);

      if (parts.length > 0) {
        return `[分享: ${parts.join(" - ").slice(0, 220)}]`;
      }
    }

    if (prompt) {
      return `[卡片: ${prompt.slice(0, 180)}]`;
    }
  } catch {
    // Non-JSON payload fallback.
  }

  return "[卡片消息]";
}

export function normalizeSegments(rawMessage: unknown): OneBotSegment[] {
  if (Array.isArray(rawMessage)) {
    return rawMessage
      .filter(
        (item): item is { type: string; data?: Record<string, unknown> } =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as { type?: unknown }).type === "string",
      )
      .map((item) => ({
        type: item.type,
        data:
          item.data && typeof item.data === "object" ? { ...item.data } : {},
      }));
  }

  if (typeof rawMessage !== "string") {
    return [];
  }

  const segments: OneBotSegment[] = [];
  let cursor = 0;

  for (const match of rawMessage.matchAll(CQ_PATTERN)) {
    const index = match.index ?? 0;

    if (index > cursor) {
      segments.push({
        type: "text",
        data: { text: unescapeCQ(rawMessage.slice(cursor, index)) },
      });
    }

    const data: Record<string, string> = {};

    if (match[2]) {
      for (const pair of match[2].split(",")) {
        const eq = pair.indexOf("=");

        if (eq > 0) {
          data[pair.slice(0, eq)] = unescapeCQ(pair.slice(eq + 1));
        }
      }
    }

    segments.push({ type: match[1]!, data });
    cursor = index + match[0].length;
  }

  if (cursor < rawMessage.length) {
    segments.push({
      type: "text",
      data: { text: unescapeCQ(rawMessage.slice(cursor)) },
    });
  }

  return segments;
}

export function extractMessageMentions(
  segments: readonly OneBotSegment[],
  botQQ: string,
  options?: { ids?: ModelIds; userNames?: ReadonlyMap<string, string> },
): MessageMentions {
  let mentionedBot = false;
  let mentionedAll = false;
  const seen = new Set<string>();
  const mentionedUsers: { qq: string; userRef?: string; name?: string }[] = [];

  for (const seg of segments) {
    if (seg.type !== "at") {
      continue;
    }

    const qq = String(seg.data.qq ?? "").trim();

    if (!qq) {
      continue;
    }

    if (qq === "all") {
      mentionedAll = true;
    } else if (botQQ && qq === botQQ) {
      mentionedBot = true;
    } else if (DIGITS_RE.test(qq) && !seen.has(qq)) {
      seen.add(qq);
      const name =
        cleanMentionName(seg.data.name, qq) ||
        options?.userNames?.get(qq) ||
        "";
      const userRef = options?.ids?.userRef(qq);

      mentionedUsers.push({
        qq,
        ...(userRef ? { userRef } : {}),
        ...(name ? { name } : {}),
      });
    }
  }

  return { mentionedBot, mentionedAll, mentionedUsers };
}

export function renderSegmentsText(
  segments: readonly OneBotSegment[],
  botQQ: string,
  botName = "树莓娘",
  ids?: ModelIds,
  userNames?: ReadonlyMap<string, string>,
): string {
  const parts: string[] = [];

  for (const seg of segments) {
    switch (seg.type) {
      case "text": {
        const text = String(seg.data.text ?? "");

        if (text) {
          parts.push(text);
        }

        break;
      }

      case "at": {
        const qq = String(seg.data.qq ?? "").trim();
        const name =
          cleanMentionName(seg.data.name, qq) || userNames?.get(qq) || "";

        if (qq === "all") {
          parts.push("@全体成员");
        } else if (qq && botQQ && qq === botQQ) {
          parts.push(`@${botName || "树莓娘"}`);
        } else if (ids && DIGITS_RE.test(qq)) {
          const ref = ids.userRef(qq);

          parts.push(name ? `@${name} (${ref})` : `@${ref}`);
        } else if (name || qq) {
          parts.push(`@${name || qq}`);
        }

        break;
      }

      case "reply": {
        break;
      }

      case "image": {
        const name = String(seg.data.summary ?? seg.data.file ?? "").trim();

        parts.push(name ? `[图片: ${name}]` : "[图片]");

        break;
      }

      case "record":
      case "audio": {
        parts.push("[语音]");

        break;
      }

      case "video": {
        parts.push("[视频]");

        break;
      }

      case "file": {
        const name = String(seg.data.name ?? seg.data.file ?? "").trim();

        parts.push(name ? `[文件: ${name}]` : "[文件]");

        break;
      }

      case "face": {
        parts.push(`[表情: ${qfaceName(seg.data.id)}]`);

        break;
      }

      case "forward": {
        parts.push("[合并转发]");

        break;
      }

      case "contact": {
        const kind = seg.data.type === "group" ? "group" : "user";
        const rawId = String(seg.data.id ?? "").trim();

        parts.push(
          formatContactCard(
            kind,
            DIGITS_RE.test(rawId) ? rawId : "",
            "",
            kind === "group" ? "推荐群聊" : "推荐好友",
            ids,
          ),
        );

        break;
      }

      case "json": {
        parts.push(summarizeJsonCard(seg.data.data, ids));

        break;
      }

      case "xml": {
        parts.push("[XML卡片消息]");

        break;
      }

      default: {
        parts.push(`[${seg.type}]`);

        break;
      }
    }
  }

  return parts.join("").trim();
}

export function parseOneBotSegments(
  rawMessage: unknown,
  botQQ: string,
  botName = "树莓娘",
  ids?: ModelIds,
  userNames?: ReadonlyMap<string, string>,
): ParsedSegments {
  const segments = normalizeSegments(rawMessage);
  const attachments: ExtractedAttachment[] = [];
  let replyToMessageId: string | null = null;
  let mentionedBot = false;

  for (const seg of segments) {
    if (seg.type === "at") {
      const qq = String(seg.data.qq ?? "").trim();

      if (qq && botQQ && qq === botQQ) {
        mentionedBot = true;
      }
    } else if (seg.type === "reply" && !replyToMessageId) {
      const id = seg.data.id ?? seg.data.seq;

      if (id !== undefined && id !== null) {
        replyToMessageId = String(id);
      }
    } else if (seg.type === "image") {
      const rawUrl = String(
        seg.data.url ?? seg.data.file ?? seg.data.file_id ?? "",
      ).trim();
      const name = String(seg.data.summary ?? seg.data.file ?? "").trim();
      const subType = String(seg.data.sub_type ?? seg.data.subType ?? "");
      const isSticker =
        subType === "1" || /动画表情|表情包|\[表情\]/.test(name);

      attachments.push({
        kind: "image",
        rawUrl,
        name,
        ...(isSticker ? { isSticker: true } : {}),
      });
    } else if (seg.type === "record" || seg.type === "audio") {
      attachments.push({
        kind: "audio",
        rawUrl: String(
          seg.data.url ?? seg.data.file ?? seg.data.file_id ?? "",
        ).trim(),
        name: String(seg.data.file ?? "").trim(),
      });
    } else if (seg.type === "file") {
      attachments.push({
        kind: "file",
        rawUrl: String(
          seg.data.url ?? seg.data.file_id ?? seg.data.file ?? "",
        ).trim(),
        name: String(seg.data.name ?? seg.data.file ?? "").trim(),
      });
    } else if (seg.type === "forward") {
      attachments.push({
        kind: "forward",
        rawUrl: String(seg.data.id ?? "").trim(),
        name: "合并转发",
        embeddedForward: Array.isArray(seg.data.content)
          ? seg.data.content
          : undefined,
      });
    }
  }

  return {
    segments,
    text: renderSegmentsText(segments, botQQ, botName, ids, userNames),
    replyToMessageId,
    mentionedBot,
    attachments,
  };
}

export function renderMessageTextForModel(
  message: Pick<MessageRecord, "text" | "segments">,
  options: {
    botQQ: string;
    botName?: string;
    ids?: ModelIds;
    userNames?: ReadonlyMap<string, string>;
  },
): string {
  if (message.segments.length === 0) {
    return message.text;
  }

  return renderSegmentsText(
    message.segments,
    options.botQQ,
    options.botName,
    options.ids,
    options.userNames,
  );
}
