import { readFile, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import type { FetchResponse } from "ofetch";

import { buildSignedStickerUrl } from "../media/stickers.ts";
import type { Store } from "../store/index.ts";
import type {
  ChatKey,
  ChatKind,
  DeliveryRecord,
  OneBotSegment,
  OutputUnit,
} from "../types.ts";
import { parseChatKey } from "../utils/chat-key.ts";
import { Logger } from "../utils/logger.ts";
import { errorMessage } from "../utils/time.ts";
import type { MessageGatewayClient } from "./client.ts";
import { assertOneBotOk, defaultChatOptions } from "./client.ts";
import { qfaceName, resolveReactionEmojiId } from "./qface.ts";

interface GatewayStatusResponse {
  id: string;
  status: "queued" | "retrying" | "sent" | "failed";
  attempts?: number;
  error?: string;
  reason?: string;
  receipt?: { message_id: string; sent_at?: string };
}

interface SentMessageContext {
  delivery: DeliveryRecord;
  chatKey: ChatKey;
  text: string;
  segments: OneBotSegment[];
  replyToMessageId: string | null;
  botQQ: string;
}

const DEFAULT_POLL_DELAYS_MS = [350, 700, 1200, 2000, 3000, 4000, 5000];
const DEFAULT_MAX_TRACK_MS = 10 * 60 * 1000;
const MAX_INLINE_IMAGE_BYTES = 512 * 1024;

export class GatewayDispatcher {
  #gateway: MessageGatewayClient;
  #store: Store;
  #publicUrl?: string;
  #mediaSignSecret?: string;
  #logger = new Logger("gateway");
  #pendingTracks = new Set<Promise<void>>();
  #abort = new AbortController();
  #pollDelaysMs: number[];
  #maxTrackMs: number;

  constructor(
    gateway: MessageGatewayClient,
    store: Store,
    options: {
      publicUrl?: string;
      mediaSignSecret?: string;
      pollDelaysMs?: number[];
      maxTrackMs?: number;
    },
  ) {
    this.#gateway = gateway;
    this.#store = store;
    this.#publicUrl = options.publicUrl;
    this.#mediaSignSecret = options.mediaSignSecret;
    this.#pollDelaysMs = options.pollDelaysMs?.length
      ? options.pollDelaysMs
      : DEFAULT_POLL_DELAYS_MS;
    this.#maxTrackMs = options.maxTrackMs ?? DEFAULT_MAX_TRACK_MS;
  }

  public async dispatchUnit(
    chatKey: ChatKey,
    unit: OutputUnit,
    botQQ: string,
  ): Promise<DeliveryRecord> {
    const delivery = await this.#store.deliveries.create(chatKey, unit);
    const { kind, chatId } = parseChatKey(chatKey);

    try {
      if (kind === "group" && !this.#gateway.isGroupAllowed(chatId)) {
        throw new Error(`群聊 ${chatId} 不在允许群聊白名单内，已拦截发送`);
      }

      if (!this.#gateway.configured) {
        throw new Error("message-gateway 未配置，无法投递消息");
      }

      if (unit.kind === "qq_reaction") {
        if (kind !== "group") {
          throw new Error("QQ 表情回应仅支持群聊消息，已拦截私聊贴表情");
        }

        const allowedIds =
          await this.#store.reactions.observedEmojiIds(chatKey);
        const emojiId = resolveReactionEmojiId(unit.emojiId, { allowedIds });
        const { body } = await this.#gateway.callAction("set_msg_emoji_like", {
          message_id: Number.isFinite(Number(unit.messageId))
            ? Number(unit.messageId)
            : unit.messageId,
          emoji_id: emojiId,
          set: !unit.remove,
        });

        assertOneBotOk("set_msg_emoji_like", body);
        await this.#store.reactions.apply({
          chatKey,
          onebotMessageId: unit.messageId,
          emojiId,
          emojiName: qfaceName(emojiId),
          userId: botQQ || "bot",
          set: !unit.remove,
        });

        return (
          (await this.#store.deliveries.updateStatus(delivery.id, {
            status: "sent",
            onebotMessageId: unit.messageId,
          })) ?? delivery
        );
      }

      if (unit.kind === "qq_poke") {
        const targetUserId = Number(unit.userId);

        if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
          throw new Error(`无效的戳一戳目标用户: ${unit.userId}`);
        }

        const { body } = await this.#gateway.callAction("send_poke", {
          user_id: targetUserId,
          ...(kind === "group" ? { group_id: Number(chatId) } : {}),
        });

        assertOneBotOk("send_poke", body);

        return (
          (await this.#store.deliveries.updateStatus(delivery.id, {
            status: "sent",
            onebotMessageId: `poke-${delivery.id}`,
          })) ?? delivery
        );
      }

      if (unit.kind === "qq_forward") {
        return await this.#dispatchForward(
          delivery,
          chatKey,
          kind,
          chatId,
          unit,
          botQQ,
        );
      }

      if (unit.kind === "qq_image") {
        return await this.#dispatchImage(
          delivery,
          chatKey,
          kind,
          chatId,
          unit,
          botQQ,
        );
      }

      const bodySegments: OneBotSegment[] =
        unit.segments && unit.segments.length > 0
          ? unit.segments
          : [{ type: "text", data: { text: unit.text } }];
      const replySeg: OneBotSegment[] = unit.quoteMessageId
        ? [{ type: "reply", data: { id: unit.quoteMessageId } }]
        : [];
      const wireSegments: OneBotSegment[] = [
        ...replySeg,
        ...bodySegments.map((seg) =>
          seg.type === "at"
            ? { type: "at", data: { qq: String(seg.data.qq ?? "") } }
            : seg,
        ),
      ];

      return await this.#sendSegments(kind, chatId, wireSegments, {
        delivery,
        chatKey,
        text: unit.text,
        segments: [...replySeg, ...bodySegments],
        replyToMessageId: unit.quoteMessageId ?? null,
        botQQ,
      });
    } catch (error) {
      const detail = errorMessage(error);
      const updated = await this.#store.deliveries.updateStatus(delivery.id, {
        status: "failed",
        error: detail,
      });

      this.#logger.warn("Delivery failed", {
        deliveryId: delivery.id,
        chatKey,
        error: detail,
      });

      return updated ?? delivery;
    }
  }

  public async waitForPendingTracks(): Promise<void> {
    await Promise.all(this.#pendingTracks);
  }

  public async close(): Promise<void> {
    this.#abort.abort();
    await this.waitForPendingTracks();
  }

  async #dispatchImage(
    delivery: DeliveryRecord,
    chatKey: ChatKey,
    kind: ChatKind,
    chatId: string,
    unit: Extract<OutputUnit, { kind: "qq_image" }>,
    botQQ: string,
  ): Promise<DeliveryRecord> {
    const { stickerId, quoteMessageId, summary } = unit;
    const isSticker = unit.isSticker ?? stickerId !== undefined;
    const signedUrl =
      stickerId === undefined
        ? null
        : buildSignedStickerUrl({
            publicUrl: this.#publicUrl,
            secret: this.#mediaSignSecret,
            stickerId,
          });
    const buildSegments = (fileRef: string): OneBotSegment[] => [
      ...(quoteMessageId
        ? [{ type: "reply", data: { id: quoteMessageId } }]
        : []),
      {
        type: "image",
        data: {
          file: fileRef,
          sub_type: isSticker ? 1 : 0,
          ...(summary ? { summary: `[${summary}]` } : {}),
        },
      },
    ];
    const fallbackLabel = isSticker ? "表情包" : "图片";
    const sentCtx: SentMessageContext = {
      delivery,
      chatKey,
      text: summary ? `[${fallbackLabel}: ${summary}]` : `[${fallbackLabel}]`,
      segments: [
        {
          type: "image",
          data: {
            ...(isSticker ? { sub_type: 1 } : {}),
            summary: summary ?? fallbackLabel,
          },
        },
      ],
      replyToMessageId: quoteMessageId ?? null,
      botQQ,
    };

    let sent: DeliveryRecord;
    const fileSize = signedUrl ? (await stat(unit.filePath)).size : Number.NaN;

    if (signedUrl && fileSize > MAX_INLINE_IMAGE_BYTES) {
      sent = await this.#sendSegments(
        kind,
        chatId,
        buildSegments(signedUrl),
        sentCtx,
      );
    } else {
      const bytes = await readFile(unit.filePath);

      try {
        sent = await this.#sendSegments(
          kind,
          chatId,
          buildSegments(`base64://${bytes.toString("base64")}`),
          sentCtx,
        );
      } catch (error) {
        if (signedUrl && /\(HTTP 413\)/.test(errorMessage(error))) {
          this.#logger.warn(
            "Inline base64 sticker hit HTTP 413; retrying with signed media URL",
            { deliveryId: delivery.id, stickerId, bytes: bytes.length },
          );
          sent = await this.#sendSegments(
            kind,
            chatId,
            buildSegments(signedUrl),
            sentCtx,
          );
        } else {
          throw error;
        }
      }
    }

    if (stickerId !== undefined) {
      await this.#store.stickers.recordUsage(stickerId).catch(() => {});
    }

    return sent;
  }

  async #dispatchForward(
    delivery: DeliveryRecord,
    chatKey: ChatKey,
    kind: ChatKind,
    chatId: string,
    unit: Extract<OutputUnit, { kind: "qq_forward" }>,
    botQQ: string,
  ): Promise<DeliveryRecord> {
    if (kind === "private") {
      const joined = `${unit.title}\n\n${unit.items.map((i) => i.text).join("\n\n")}`;
      const segments: OneBotSegment[] = [
        { type: "text", data: { text: joined } },
      ];

      return this.#sendSegments("private", chatId, segments, {
        delivery,
        chatKey,
        text: joined,
        segments,
        replyToMessageId: null,
        botQQ,
      });
    }

    const botName =
      this.#gateway.getSettings()?.bot.names[0]?.trim() || "树莓娘";
    const { body } = await this.#gateway.callAction<{
      message_id?: string | number;
    }>("send_group_forward_msg", {
      group_id: Number(chatId),
      messages: unit.items.map((item) => ({
        type: "node",
        data: {
          user_id: botQQ || "0",
          nickname: botName,
          content: [{ type: "text", data: { text: item.text } }],
        },
      })),
      source: unit.title,
      summary: `查看 ${unit.items.length} 条内容`,
      prompt: `[${unit.title}]`,
    });

    assertOneBotOk("send_group_forward_msg", body);

    return this.#markSent(
      String(body.data?.message_id ?? `fwd-${delivery.id}`),
      {
        delivery,
        chatKey,
        text: `[${unit.title}]\n${unit.items.map((i) => i.text).join("\n")}`,
        segments: [],
        replyToMessageId: null,
        botQQ,
      },
    );
  }

  async #sendSegments(
    kind: ChatKind,
    chatId: string,
    wireSegments: OneBotSegment[],
    ctx: SentMessageContext,
  ): Promise<DeliveryRecord> {
    const action =
      kind === "group" ? "send_group_msg_async" : "send_private_msg_async";
    const params =
      kind === "group"
        ? { group_id: Number(chatId), message: wireSegments }
        : { user_id: Number(chatId), message: wireSegments };
    const { body } = await this.#gateway.callAction<{
      delivery_id?: string;
      message_id?: string | number;
    }>(action, params);

    assertOneBotOk(action, body, { allowAsync: true });

    const gatewayDeliveryId = body.data?.delivery_id ?? null;

    if (gatewayDeliveryId) {
      const updated = await this.#store.deliveries.updateStatus(
        ctx.delivery.id,
        { status: "queued", gatewayDeliveryId },
      );

      this.#spawnTracker(gatewayDeliveryId, ctx);

      return updated ?? ctx.delivery;
    }

    return this.#markSent(
      body.data?.message_id
        ? String(body.data.message_id)
        : `sent-${ctx.delivery.id}`,
      ctx,
    );
  }

  #spawnTracker(gatewayDeliveryId: string, ctx: SentMessageContext): void {
    const task = this.#trackDelivery(gatewayDeliveryId, ctx)
      .catch((error) => {
        this.#logger.warn("Delivery status tracking failed", {
          deliveryId: ctx.delivery.id,
          gatewayDeliveryId,
          error: errorMessage(error),
        });
      })
      .finally(() => {
        this.#pendingTracks.delete(task);
      });

    this.#pendingTracks.add(task);
  }

  async #trackDelivery(
    gatewayDeliveryId: string,
    ctx: SentMessageContext,
  ): Promise<void> {
    const statusPath = `/api/v1/accounts/${encodeURIComponent(this.#gateway.account)}/message-status/${encodeURIComponent(gatewayDeliveryId)}`;
    const startedAt = Date.now();
    const deadline = startedAt + this.#maxTrackMs;
    let attempt = 0;
    let lastSig = "queued||";

    while (!this.#abort.signal.aborted) {
      const remainingMs = deadline - Date.now();

      if (remainingMs <= 0) {
        break;
      }

      const nextDelayMs =
        this.#pollDelaysMs[Math.min(attempt, this.#pollDelaysMs.length - 1)]!;

      try {
        await delay(Math.min(nextDelayMs, remainingMs), undefined, {
          signal: this.#abort.signal,
        });
      } catch (error) {
        if (this.#abort.signal.aborted) {
          return;
        }

        throw error;
      }

      attempt++;

      let res: FetchResponse<GatewayStatusResponse>;

      try {
        res = await this.#gateway.api.raw<GatewayStatusResponse>(statusPath, {
          signal: AbortSignal.any([
            AbortSignal.timeout(10_000),
            this.#abort.signal,
          ]),
          ignoreResponseError: true,
        });
      } catch (error) {
        if (this.#abort.signal.aborted) {
          return;
        }

        this.#logger.debug("Delivery status poll request failed; retrying", {
          deliveryId: ctx.delivery.id,
          gatewayDeliveryId,
          attempt,
          error: errorMessage(error),
        });

        continue;
      }

      if (res.status === 404) {
        await this.#store.deliveries.updateStatus(ctx.delivery.id, {
          status: "failed",
          error: "Gateway delivery status not found (evicted or restarted)",
        });

        return;
      }

      const state = res.ok ? res._data : null;

      if (!state) {
        continue;
      }

      if (state.status === "sent") {
        await this.#markSent(
          state.receipt?.message_id ?? `gw-${gatewayDeliveryId}`,
          ctx,
        );

        return;
      }

      if (state.status === "failed") {
        await this.#store.deliveries.updateStatus(ctx.delivery.id, {
          status: "failed",
          error: state.error || state.reason || "gateway delivery failed",
        });

        return;
      }

      const sig = `${state.status}|${state.attempts ?? ""}|${state.error ?? ""}`;

      if (sig !== lastSig) {
        lastSig = sig;
        await this.#store.deliveries.updateStatus(ctx.delivery.id, {
          status: state.status,
          ...(state.attempts === undefined ? {} : { attempts: state.attempts }),
          ...(state.error ? { error: state.error } : {}),
        });
      }
    }

    if (this.#abort.signal.aborted) {
      return;
    }

    const elapsedMs = Date.now() - startedAt;

    this.#logger.warn("Delivery status tracking timed out", {
      deliveryId: ctx.delivery.id,
      gatewayDeliveryId,
      attempts: attempt,
      elapsedMs,
    });
    await this.#store.deliveries.updateStatus(ctx.delivery.id, {
      status: "failed",
      error: `Gateway delivery status tracking timed out after ${Math.round(elapsedMs / 1000)}s`,
    });
  }

  async #markSent(
    onebotMessageId: string,
    ctx: SentMessageContext,
  ): Promise<DeliveryRecord> {
    const { kind, chatId } = parseChatKey(ctx.chatKey);
    const settings = this.#gateway.getSettings();
    const [updated] = await Promise.all([
      this.#store.deliveries.updateStatus(ctx.delivery.id, {
        status: "sent",
        onebotMessageId,
      }),
      this.#gateway.ensureChatWithTitle(
        kind,
        chatId,
        defaultChatOptions(kind, settings),
      ),
      this.#store.messages.capture({
        kind,
        chatId,
        onebotMessageId,
        userId: ctx.botQQ || "bot",
        senderName: settings?.bot.names[0]?.trim() || "树莓娘",
        text: ctx.text,
        segments: ctx.segments,
        replyToMessageId: ctx.replyToMessageId,
        isBot: true,
        mentionedBot: false,
        sentAt: Date.now(),
      }),
    ]);

    return updated!;
  }
}
