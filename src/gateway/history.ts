import type { Store } from "../store/index.ts";
import type { ChatKind } from "../types.ts";
import { makeChatKey } from "../utils/chat-key.ts";
import { Logger } from "../utils/logger.ts";
import { errorMessage } from "../utils/time.ts";
import type { GatewayDirectory, GatewayTransport } from "./directory.ts";
import { parseOneBotSegments } from "./segments.ts";

const BRIDGE_PAGE_COUNT = 500;
const MAX_BRIDGE_PAGES = 60;

interface HistoryAnchor {
  onebotMessageId: string;
  sentAt: number;
}

type HistoryPageResult =
  | { ok: true; messages: Record<string, unknown>[] }
  | { ok: false; reason: string };

type ReanchorResult =
  | { status: "anchored"; cursor: string | undefined }
  | { status: "reached_start" }
  | { status: "limit_exceeded"; bridgedPages: number };

const extractRawSentAtMs = (raw: Record<string, unknown>): number | null =>
  typeof raw.time === "number" && raw.time > 0 ? raw.time * 1000 : null;

function extractRawCursor(raw: Record<string, unknown>): string | null {
  const value = raw.message_seq ?? raw.message_id;

  if (value === undefined || value === null) {
    return null;
  }

  const text = String(value).trim();

  return text || null;
}

export interface SyncHistoryOptions {
  count?: number;
  maxPages?: number;
  mode?: "latest" | "older";
  targetStartTimeMs?: number;
  stepBackIfLatestCached?: boolean;
}

export interface SyncHistoryResult {
  fetched: number;
  imported: number;
  pages: number;
  oldestSentAt: number | null;
  newestSentAt: number | null;
  reachedStart: boolean;
}

export class GatewayHistorySync {
  #transport: GatewayTransport;
  #directory: GatewayDirectory;
  #store: Store;
  #logger = new Logger("gateway:history");
  #warmedChats = new Set<string>();
  #inFlightWarms = new Map<string, Promise<void>>();

  constructor(
    transport: GatewayTransport,
    directory: GatewayDirectory,
    store: Store,
  ) {
    this.#transport = transport;
    this.#directory = directory;
    this.#store = store;
  }

  public async getForwardMsg(forwardId: string): Promise<unknown[]> {
    if (!this.#transport.configured) {
      return [];
    }

    const { body } = await this.#transport.callAction<
      { messages?: unknown[] } | unknown[]
    >("get_forward_msg", { id: forwardId, message_id: forwardId });
    const data = body.data;

    return Array.isArray(data) ? data : (data?.messages ?? []);
  }

  public async syncChatHistory(
    kind: ChatKind,
    chatId: string,
    options: SyncHistoryOptions = {},
  ): Promise<SyncHistoryResult> {
    if (
      !this.#transport.configured ||
      (kind === "group" && !this.#transport.isGroupAllowed(chatId))
    ) {
      return {
        fetched: 0,
        imported: 0,
        pages: 0,
        oldestSentAt: null,
        newestSentAt: null,
        reachedStart: true,
      };
    }

    const chatKey = makeChatKey(kind, chatId);
    const count = Math.min(500, Math.max(1, options.count ?? 200));
    const maxPages = Math.min(5, Math.max(1, options.maxPages ?? 1));
    const mode = options.mode ?? "latest";

    let cursorSeq: string | undefined;
    let anchor: HistoryAnchor | null = null;

    if (mode === "older") {
      const oldest = await this.#store.messages.oldestGatewayMessage(chatKey);

      if (oldest) {
        anchor = {
          onebotMessageId: oldest.onebotMessageId,
          sentAt: oldest.sentAt,
        };
        cursorSeq = oldest.onebotMessageId;
      }
    }

    let fetched = 0;
    let imported = 0;
    let pages = 0;
    let oldestSentAt: number | null = null;
    let newestSentAt: number | null = null;
    let reachedStart = false;

    function recordRange(pageOldest: number | null, pageNewest: number | null) {
      if (
        pageOldest !== null &&
        (oldestSentAt === null || pageOldest < oldestSentAt)
      ) {
        oldestSentAt = pageOldest;
      }

      if (
        pageNewest !== null &&
        (newestSentAt === null || pageNewest > newestSentAt)
      ) {
        newestSentAt = pageNewest;
      }
    }

    for (let page = 0; page < maxPages; page++) {
      const resolved = await this.#fetchPageWithReanchor(
        kind,
        chatId,
        count,
        cursorSeq,
        { anchor: page === 0 ? anchor : null },
      );

      cursorSeq = resolved.cursorSeq;

      if (resolved.reachedStart || resolved.messages.length === 0) {
        reachedStart = true;

        break;
      }

      const rawMessages = resolved.messages;
      const batch = await this.#ingestHistoricalMessages(
        kind,
        chatId,
        rawMessages,
      );

      fetched += rawMessages.length;
      imported += batch.imported;
      pages++;
      recordRange(batch.oldestSentAt, batch.newestSentAt);

      if (
        options.targetStartTimeMs !== undefined &&
        oldestSentAt !== null &&
        oldestSentAt <= options.targetStartTimeMs
      ) {
        break;
      }

      if (
        page === 0 &&
        mode === "latest" &&
        batch.imported === 0 &&
        options.stepBackIfLatestCached &&
        maxPages === 1
      ) {
        const oldest = await this.#store.messages.oldestGatewayMessage(chatKey);
        const stepCursor = oldest?.onebotMessageId;

        if (oldest && stepCursor && stepCursor !== cursorSeq) {
          const initialBridgeCursor =
            batch.oldestCursor &&
            batch.oldestSentAt !== null &&
            batch.oldestSentAt > oldest.sentAt
              ? batch.oldestCursor
              : undefined;
          const olderResolved = await this.#fetchPageWithReanchor(
            kind,
            chatId,
            count,
            stepCursor,
            {
              anchor: {
                onebotMessageId: oldest.onebotMessageId,
                sentAt: oldest.sentAt,
              },
              initialBridgeCursor,
            },
          );

          if (
            olderResolved.reachedStart ||
            olderResolved.messages.length === 0
          ) {
            reachedStart = true;
          } else {
            const olderBatch = await this.#ingestHistoricalMessages(
              kind,
              chatId,
              olderResolved.messages,
            );

            fetched += olderResolved.messages.length;
            imported += olderBatch.imported;
            pages++;
            recordRange(olderBatch.oldestSentAt, olderBatch.newestSentAt);

            if (olderBatch.imported === 0) {
              reachedStart = true;
            }
          }
        }

        break;
      }

      const nextCursor = batch.oldestCursor;

      if (
        !nextCursor ||
        nextCursor === cursorSeq ||
        (cursorSeq !== undefined && batch.imported === 0)
      ) {
        reachedStart = true;

        break;
      }

      cursorSeq = nextCursor;
    }

    return {
      fetched,
      imported,
      pages,
      oldestSentAt,
      newestSentAt,
      reachedStart,
    };
  }

  public async warmChatHistory(
    kind: ChatKind,
    chatId: string,
    count = 100,
  ): Promise<void> {
    if (
      !this.#transport.configured ||
      (kind === "group" && !this.#transport.isGroupAllowed(chatId))
    ) {
      return;
    }

    const chatKey = makeChatKey(kind, chatId);

    if (this.#warmedChats.has(chatKey)) {
      return;
    }

    const existing = this.#inFlightWarms.get(chatKey);

    if (existing) {
      await existing;

      return;
    }

    const task = (async () => {
      try {
        await this.syncChatHistory(kind, chatId, {
          count,
          mode: "latest",
          maxPages: 1,
        });
        this.#warmedChats.add(chatKey);
      } catch (error) {
        this.#logger.warn("Warm chat history sync failed", {
          chatKey,
          error: errorMessage(error),
        });
      } finally {
        this.#inFlightWarms.delete(chatKey);
      }
    })();

    this.#inFlightWarms.set(chatKey, task);
    await task;
  }

  async #fetchPageWithReanchor(
    kind: ChatKind,
    chatId: string,
    count: number,
    cursorSeq: string | undefined,
    options: {
      anchor: HistoryAnchor | null;
      initialBridgeCursor?: string;
    },
  ): Promise<{
    messages: Record<string, unknown>[];
    cursorSeq: string | undefined;
    reachedStart: boolean;
  }> {
    const action =
      kind === "group" ? "get_group_msg_history" : "get_friend_msg_history";
    const chatKey = makeChatKey(kind, chatId);
    const first = await this.#fetchHistoryPage(kind, chatId, count, cursorSeq);

    if (first.ok) {
      return {
        messages: first.messages,
        cursorSeq,
        reachedStart: first.messages.length === 0,
      };
    }

    if (!cursorSeq || !options.anchor) {
      throw new Error(
        `Gateway ${action} failed for ${chatKey}: ${first.reason}`,
      );
    }

    this.#logger.info("History cursor rejected by gateway, re-anchoring", {
      chatKey,
      cursorSeq,
      reason: first.reason,
    });

    const reanchor = await this.#reanchorHistoryCursor(
      kind,
      chatId,
      options.anchor,
      options.initialBridgeCursor,
    );

    if (reanchor.status === "reached_start") {
      return { messages: [], cursorSeq, reachedStart: true };
    }

    if (reanchor.status === "limit_exceeded") {
      throw new Error(
        `历史游标 ${cursorSeq} 已失效，向前桥接 ${reanchor.bridgedPages} 页仍未到达本地最早记录（${new Date(options.anchor.sentAt).toISOString()}）`,
      );
    }

    const retried = await this.#fetchHistoryPage(
      kind,
      chatId,
      count,
      reanchor.cursor,
    );

    if (!retried.ok) {
      throw new Error(
        `Gateway ${action} failed after re-anchor for ${chatKey}: ${retried.reason}`,
      );
    }

    return {
      messages: retried.messages,
      cursorSeq: reanchor.cursor,
      reachedStart: retried.messages.length === 0,
    };
  }

  async #reanchorHistoryCursor(
    kind: ChatKind,
    chatId: string,
    anchor: HistoryAnchor,
    initialBridgeCursor?: string,
  ): Promise<ReanchorResult> {
    const chatKey = makeChatKey(kind, chatId);
    let bridgeCursor: string | undefined = initialBridgeCursor;

    for (let step = 0; step < MAX_BRIDGE_PAGES; step++) {
      const page = await this.#fetchHistoryPage(
        kind,
        chatId,
        BRIDGE_PAGE_COUNT,
        bridgeCursor,
        { lightweight: true },
      );

      if (!page.ok) {
        throw new Error(
          `Gateway history re-anchor failed for ${chatKey}: ${page.reason}`,
        );
      }

      if (page.messages.length === 0) {
        return { status: "reached_start" };
      }

      const exactMatch = page.messages.find(
        (raw) =>
          String(raw.message_id ?? "") === anchor.onebotMessageId ||
          String(raw.message_seq ?? "") === anchor.onebotMessageId,
      );

      if (exactMatch) {
        const cursor = extractRawCursor(exactMatch);

        if (cursor) {
          return { status: "anchored", cursor };
        }
      }

      let pageOldestSentAt: number | null = null;
      let pageOldestCursor: string | null = null;
      let oldestAtOrAfterAnchorSentAt: number | null = null;
      let oldestAtOrAfterAnchorCursor: string | null = null;

      for (const raw of page.messages) {
        const sentAt = extractRawSentAtMs(raw);
        const cursor = extractRawCursor(raw);

        if (!cursor) {
          continue;
        }

        if (
          sentAt !== null &&
          (pageOldestSentAt === null || sentAt < pageOldestSentAt)
        ) {
          pageOldestSentAt = sentAt;
          pageOldestCursor = cursor;
        } else {
          pageOldestCursor ??= cursor;
        }

        if (
          sentAt !== null &&
          sentAt >= anchor.sentAt &&
          (oldestAtOrAfterAnchorSentAt === null ||
            sentAt < oldestAtOrAfterAnchorSentAt)
        ) {
          oldestAtOrAfterAnchorSentAt = sentAt;
          oldestAtOrAfterAnchorCursor = cursor;
        }
      }

      if (pageOldestSentAt !== null && pageOldestSentAt <= anchor.sentAt) {
        if (oldestAtOrAfterAnchorCursor) {
          return { status: "anchored", cursor: oldestAtOrAfterAnchorCursor };
        }

        return { status: "anchored", cursor: bridgeCursor };
      }

      if (!pageOldestCursor || pageOldestCursor === bridgeCursor) {
        return { status: "reached_start" };
      }

      bridgeCursor = pageOldestCursor;
    }

    return { status: "limit_exceeded", bridgedPages: MAX_BRIDGE_PAGES };
  }

  async #fetchHistoryPage(
    kind: ChatKind,
    chatId: string,
    count: number,
    cursorSeq?: string,
    options: { lightweight?: boolean } = {},
  ): Promise<HistoryPageResult> {
    const action =
      kind === "group" ? "get_group_msg_history" : "get_friend_msg_history";
    const params: Record<string, unknown> = {
      [kind === "group" ? "group_id" : "user_id"]: Number(chatId),
      count: Math.min(500, Math.max(1, count)),
    };

    if (cursorSeq !== undefined && cursorSeq !== "") {
      const numericSeq = Number(cursorSeq);

      params.message_seq = Number.isFinite(numericSeq) ? numericSeq : cursorSeq;
      params.reverseOrder = true;
    }

    if (options.lightweight) {
      params.disable_get_url = true;
      params.parse_mult_msg = false;
    }

    const { body } = await this.#transport.callAction<
      { messages?: Record<string, unknown>[] } | Record<string, unknown>[]
    >(action, params);

    if (
      body.status === "failed" ||
      (typeof body.retcode === "number" && body.retcode !== 0)
    ) {
      const reason =
        body.message?.trim() ||
        body.wording?.trim() ||
        `retcode ${body.retcode ?? "unknown"}`;

      return { ok: false, reason };
    }

    const messages = Array.isArray(body.data)
      ? body.data
      : (body.data?.messages ?? []);

    return { ok: true, messages };
  }

  async #ingestHistoricalMessages(
    kind: ChatKind,
    chatId: string,
    rawMessages: Record<string, unknown>[],
  ): Promise<{
    imported: number;
    oldestSentAt: number | null;
    newestSentAt: number | null;
    oldestCursor: string | null;
  }> {
    const settings = this.#transport.getSettings();
    const sorted = [...rawMessages].sort(
      (a, b) => Number(a.time ?? 0) - Number(b.time ?? 0),
    );

    await this.#directory.ensureChatWithTitle(kind, chatId, {
      enabled:
        kind === "group"
          ? (settings?.policy.groupDefaultMode ?? "mention_only") !== "off"
          : (settings?.policy.privateDefaultEnabled ?? true),
      triggerMode:
        kind === "group"
          ? (settings?.policy.groupDefaultMode ?? "mention_only")
          : "smart_observe",
    });

    let imported = 0;
    let oldestSentAt: number | null = null;
    let newestSentAt: number | null = null;
    let oldestCursor: string | null = null;

    for (const raw of sorted) {
      const userId = String(raw.user_id ?? "");
      const onebotMessageId = String(raw.message_id ?? "");

      if (!userId || !onebotMessageId) {
        continue;
      }

      const botQQ = settings?.bot.botQQ || String(raw.self_id ?? "");
      const parsed = parseOneBotSegments(
        raw.message ?? raw.raw_message ?? "",
        botQQ,
        settings?.bot.names[0],
      );
      const mentionEnriched = await this.#directory.enrichMentionNames(
        kind,
        chatId,
        parsed.segments,
        botQQ,
      );
      const messageText = mentionEnriched
        ? parseOneBotSegments(parsed.segments, botQQ, settings?.bot.names[0])
            .text
        : parsed.text;
      const sender = raw.sender as
        { nickname?: string; card?: string } | undefined;
      const isBot = Boolean(botQQ && userId === botQQ);
      const senderName = await this.#directory.resolveSenderName({
        userId,
        isBot,
        card: sender?.card,
        nickname: sender?.nickname,
      });
      const sentAt =
        typeof raw.time === "number" && raw.time > 0
          ? raw.time * 1000
          : Date.now();

      const { created } = await this.#store.messages.capture({
        kind,
        chatId,
        onebotMessageId,
        userId,
        senderName,
        text: messageText,
        segments: parsed.segments,
        replyToMessageId: parsed.replyToMessageId,
        isBot,
        mentionedBot: parsed.mentionedBot,
        sentAt,
      });

      if (created) {
        imported++;
      }

      if (oldestSentAt === null || sentAt < oldestSentAt) {
        oldestSentAt = sentAt;
        oldestCursor = String(raw.message_seq ?? raw.message_id);
      }

      if (newestSentAt === null || sentAt > newestSentAt) {
        newestSentAt = sentAt;
      }
    }

    return { imported, oldestSentAt, newestSentAt, oldestCursor };
  }
}
