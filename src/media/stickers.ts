import { createHmac, timingSafeEqual } from "node:crypto";

import { imageSize } from "image-size";

import type { RuntimeSettings } from "../config/settings.ts";
import type { ExtractedAttachment } from "../gateway/segments.ts";
import type { Store } from "../store/index.ts";
import type { MessageAssetRecord } from "../types.ts";

export interface ImageDimensions {
  width: number;
  height: number;
}

const DEFAULT_STICKER_URL_TTL_MS = 15 * 60 * 1000;
const LOOPBACK_HOSTS = new Set([
  "0.0.0.0",
  "127.0.0.1",
  "::1",
  "[::1]",
  "localhost",
]);
const NON_STICKER_TEXT_RE =
  /(?:群聊|聊天|对话|微信|QQ|网页|页面|浏览器|管理后台|后台|控制台|工作流|终端|代码|报错|错误|日志|系统|手机|电脑|桌面|屏幕|通知|弹窗|设置|面板|应用|软件|界面)截图|录屏|聊天记录|对话界面|网页界面|管理后台|后台界面|控制台界面|报错信息|代码片段|终端输出|命令行|二维码|付款码|收款码|行程码|发票|通知横条/;
const SCREENSHOT_CONTEXT_RE =
  /手机屏幕|电脑屏幕|浏览器窗口|微信界面|QQ界面|系统设置页面|通知栏/;
const MIN_STICKER_ASPECT = 0.45;
const MAX_STICKER_ASPECT = 2.8;
const EMOTION_KEYWORDS = [
  "开心",
  "笑",
  "好笑",
  "无语",
  "惊讶",
  "震惊",
  "委屈",
  "哭",
  "生气",
  "傲娇",
  "可爱",
  "猫",
  "狗",
  "贴贴",
  "吃瓜",
  "疑问",
  "点赞",
  "赞",
  "摸鱼",
  "害羞",
  "吐槽",
  "害怕",
  "加油",
  "晚安",
  "早安",
];

export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  try {
    const info = imageSize(bytes);

    if (!info.width || !info.height) {
      return null;
    }

    const rotated = info.orientation !== undefined && info.orientation >= 5;

    return rotated
      ? { width: info.height, height: info.width }
      : { width: info.width, height: info.height };
  } catch {
    return null;
  }
}

export function checkStickerEligibility(input: {
  bytes?: Uint8Array;
  meaning?: string | null;
  transcript?: string | null;
}): { ok: true } | { ok: false; reason: string } {
  const combinedText = [input.meaning ?? "", input.transcript ?? ""]
    .join(" ")
    .trim();

  if (
    combinedText &&
    (NON_STICKER_TEXT_RE.test(combinedText) ||
      SCREENSHOT_CONTEXT_RE.test(combinedText))
  ) {
    return {
      ok: false,
      reason: "该图片看起来是截图、界面或普通资料图，不是表情包，已拒绝收录",
    };
  }

  if (input.bytes) {
    const dims = readImageDimensions(input.bytes);

    if (dims) {
      const aspect = dims.width / dims.height;

      if (aspect < MIN_STICKER_ASPECT || aspect > MAX_STICKER_ASPECT) {
        return {
          ok: false,
          reason: `图片尺寸比例异常（${dims.width}×${dims.height}，疑似长截图或通知横条），不符合表情包规格`,
        };
      }
    }
  }

  return { ok: true };
}

export function isPublicMediaOrigin(rawUrl: string | undefined): boolean {
  const trimmed = rawUrl?.trim();

  if (!trimmed || !URL.canParse(trimmed)) {
    return false;
  }

  const parsed = new URL(trimmed);

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  const host = parsed.hostname.toLowerCase();

  return !LOOPBACK_HOSTS.has(host) && !host.startsWith("127.");
}

const signStickerPayload = (
  secret: string,
  stickerId: number,
  expiresAtMs: number,
): string =>
  createHmac("sha256", secret)
    .update(`berry-sticker:${stickerId}:${expiresAtMs}`)
    .digest("base64url");

export function buildSignedStickerUrl(options: {
  publicUrl?: string;
  secret?: string;
  stickerId: number;
  ttlMs?: number;
  now?: number;
}): string | null {
  const secret = options.secret?.trim();

  if (
    !secret ||
    !Number.isInteger(options.stickerId) ||
    options.stickerId <= 0 ||
    !isPublicMediaOrigin(options.publicUrl)
  ) {
    return null;
  }

  const origin = options.publicUrl!.trim().replace(/\/+$/, "");
  const exp =
    (options.now ?? Date.now()) + (options.ttlMs ?? DEFAULT_STICKER_URL_TTL_MS);
  const sig = signStickerPayload(secret, options.stickerId, exp);

  return `${origin}/api/media/stickers/${options.stickerId}?exp=${exp}&sig=${sig}`;
}

export function verifySignedStickerParams(options: {
  secret?: string;
  stickerId: number;
  exp: number;
  sig: string;
  now?: number;
}): boolean {
  const secret = options.secret?.trim();

  if (
    !secret ||
    !Number.isInteger(options.stickerId) ||
    options.stickerId <= 0 ||
    !Number.isFinite(options.exp) ||
    options.exp <= (options.now ?? Date.now()) ||
    !options.sig
  ) {
    return false;
  }

  const expected = Buffer.from(
    signStickerPayload(secret, options.stickerId, options.exp),
    "utf8",
  );
  const provided = Buffer.from(options.sig, "utf8");

  return (
    expected.length === provided.length && timingSafeEqual(expected, provided)
  );
}

export async function maybeCollectSticker(
  store: Store,
  record: MessageAssetRecord,
  attachment: ExtractedAttachment,
  file: { sha256: string; filePath: string; mimeType: string; bytes: Buffer },
  description: string,
  settings: RuntimeSettings,
): Promise<void> {
  if (
    !settings.social.stickerCollectEnabled ||
    !record.chatKey.startsWith("group:")
  ) {
    return;
  }

  const isLikelySticker =
    Boolean(attachment.isSticker) ||
    (file.mimeType === "image/gif" && file.bytes.length <= 2 * 1024 * 1024);

  if (
    !isLikelySticker ||
    !checkStickerEligibility({ bytes: file.bytes, transcript: description }).ok
  ) {
    return;
  }

  const cleanMeaning = description
    .replace(/\*\*[^*]+\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  const tags = EMOTION_KEYWORDS.filter((kw) => cleanMeaning.includes(kw)).slice(
    0,
    6,
  );
  const status = settings.social.stickerAutoApprove ? "approved" : "pending";

  await store.stickers.collectIfAbsent(
    {
      sha256: file.sha256,
      filePath: file.filePath,
      mimeType: file.mimeType,
      meaning: cleanMeaning || attachment.name || "表情包",
      tags: tags.length > 0 ? tags : ["表情包"],
      sourceChatKey: record.chatKey,
      status,
      enabled: true,
      reviewedBy: status === "approved" ? "自动通过" : null,
    },
    { maxCount: settings.social.stickerMaxCount },
  );
}
