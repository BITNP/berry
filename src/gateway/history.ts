import type { Store } from "../store/index.ts";
import type { CaptureMessageInput } from "../store/messages.ts";
import type { ChatKind } from "../types.ts";
import { makeChatKey } from "../utils/chat-key.ts";
import { Logger } from "../utils/logger.ts";
import { errorMessage } from "../utils/time.ts";
import type { MessageGatewayClient } from "./client.ts";
import { defaultChatOptions } from "./client.ts";
import { parseOneBotSegments, renderSegmentsText } from "./segments.ts";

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

const rawSentAtMs = (raw: Record<string, unknown>): number | null =>
  typeof raw.time === "number" && raw.time > 0 ? raw.time * 1000 : null;

function rawCursor(raw: Record<string, unknown>): string | null {
  const value = raw.message_seq ?? raw.message_id;

  return value === undefined || value === null
    ? null
    : String(value).trim() || null;
}

export class GatewayHistorySync {
  #gateway: MessageGatewayClient;
  #store: Store;
  #logger = new Logger("gateway:history");
  #warmedChats = new Set<string>();
  #inFlightWarms = new Map<string, Promise<void>>();

  constructor(gateway: MessageGatewayClient, store: Store) {
    this.#gateway = gateway;
    this.#store = store;
  }

  public async getForwardMsg(forwardId: string): Promise<unknown[]> {
    if (!this.#gateway.configured) {
      return [];
    }

    const { body } = await this.#gateway.callAction<
      { messages?: unknown[] } | unknown[]
    >("get_forward_msg", { id: forwardId, message_id: forwardId });

    return Array.isArray(body.data) ? body.data : (body.data?.messages ?? []);
  }

  public async syncChatHistory(
    kind: ChatKind,
    chatId: string,
    options: SyncHistoryOptions = {},
  ): Promise<SyncHistoryResult> {
    if (
      !this.#gateway.configured ||
      (kind === "group" && !this.#gateway.isGroupAllowed(chatId))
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
    let initialBridgeCursor: string | undefined;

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
    let steppedBack = false;

    for (let page = 0; page < maxPages || steppedBack; page++) {
      const resolved = await this.#fetchPageWithReanchor(
        kind,
        chatId,
        count,
        cursorSeq,
        {
          anchor: page === 0 || steppedBack ? anchor : null,
          initialBridgeCursor: steppedBack ? initialBridgeCursor : undefined,
        },
      );

      cursorSeq = resolved.cursorSeq;

      if (resolved.reachedStart || resolved.messages.length === 0) {
        reachedStart = true;

        break;
      }

      const batch = await this.#ingestHistoricalMessages(
        kind,
        chatId,
        resolved.messages,
      );

      fetched += resolved.messages.length;
      imported += batch.imported;
      pages++;
      if (
        batch.oldestSentAt !== null &&
        (oldestSentAt === null || batch.oldestSentAt < oldestSentAt)
      ) {
        oldestSentAt = batch.oldestSentAt;
      }

      if (
        batch.newestSentAt !== null &&
        (newestSentAt === null || batch.newestSentAt > newestSentAt)
      ) {
        newestSentAt = batch.newestSentAt;
      }

      if (mode === "latest" && page === 0) {
        this.#warmedChats.add(chatKey);
      }

      if (steppedBack) {
        if (batch.imported === 0) {
          reachedStart = true;
        }

        break;
      }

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

        if (oldest && oldest.onebotMessageId !== cursorSeq) {
          anchor = {
            onebotMessageId: oldest.onebotMessageId,
            sentAt: oldest.sentAt,
          };
          initialBridgeCursor =
            batch.oldestCursor &&
            batch.oldestSentAt !== null &&
            batch.oldestSentAt > oldest.sentAt
              ? batch.oldestCursor
              : undefined;
          cursorSeq = oldest.onebotMessageId;
          steppedBack = true;

          continue;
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
      !this.#gateway.configured ||
      (kind === "group" && !this.#gateway.isGroupAllowed(chatId))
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
    options: { anchor: HistoryAnchor | null; initialBridgeCursor?: string },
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
        const cursor = rawCursor(exactMatch);

        if (cursor) {
          return { status: "anchored", cursor };
        }
      }

      let pageOldestSentAt: number | null = null;
      let pageOldestCursor: string | null = null;
      let oldestAtOrAfterSentAt: number | null = null;
      let oldestAtOrAfterCursor: string | null = null;

      for (const raw of page.messages) {
        const sentAt = rawSentAtMs(raw);
        const cursor = rawCursor(raw);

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
          (oldestAtOrAfterSentAt === null || sentAt < oldestAtOrAfterSentAt)
        ) {
          oldestAtOrAfterSentAt = sentAt;
          oldestAtOrAfterCursor = cursor;
        }
      }

      if (pageOldestSentAt !== null && pageOldestSentAt <= anchor.sentAt) {
        return {
          status: "anchored",
          cursor: oldestAtOrAfterCursor ?? bridgeCursor,
        };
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

    if (cursorSeq) {
      const numericSeq = Number(cursorSeq);

      params.message_seq = Number.isFinite(numericSeq) ? numericSeq : cursorSeq;
      params.reverseOrder = true;
    }

    if (options.lightweight) {
      params.disable_get_url = true;
      params.parse_mult_msg = false;
    }

    const { body } = await this.#gateway.callAction<
      { messages?: Record<string, unknown>[] } | Record<string, unknown>[]
    >(action, params);

    if (
      body.status === "failed" ||
      (typeof body.retcode === "number" && body.retcode !== 0)
    ) {
      return {
        ok: false,
        reason:
          body.message?.trim() ||
          body.wording?.trim() ||
          `retcode ${body.retcode ?? "unknown"}`,
      };
    }

    return {
      ok: true,
      messages: Array.isArray(body.data)
        ? body.data
        : (body.data?.messages ?? []),
    };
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
    const settings = this.#gateway.getSettings();
    const botName = settings?.bot.names[0];
    const sorted = [...rawMessages].sort(
      (a, b) => Number(a.time ?? 0) - Number(b.time ?? 0),
    );

    const parsedItems = sorted
      .map((raw) => {
        const userId = String(raw.user_id ?? "");
        const onebotMessageId = String(raw.message_id ?? "");

        if (!userId || !onebotMessageId) {
          return null;
        }

        const botQQ = settings?.bot.botQQ || String(raw.self_id ?? "");
        const parsed = parseOneBotSegments(
          raw.message ?? raw.raw_message ?? "",
          botQQ,
          botName,
        );
        const sender = raw.sender as
          { nickname?: string; card?: string } | undefined;

        return {
          raw,
          userId,
          onebotMessageId,
          botQQ,
          isBot: Boolean(botQQ && userId === botQQ),
          sender,
          parsed,
          sentAt: rawSentAtMs(raw) ?? Date.now(),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    // Run chat title ensure + concurrent mention/sender enrichment for the whole page.
    const [, prepared] = await Promise.all([
      this.#gateway.ensureChatWithTitle(
        kind,
        chatId,
        defaultChatOptions(kind, settings),
      ),
      Promise.all(
        parsedItems.map(async (item) => {
          const [mentionEnriched, senderName] = await Promise.all([
            this.#gateway.enrichMentionNames(
              kind,
              chatId,
              item.parsed.segments,
              item.botQQ,
            ),
            this.#gateway.resolveSenderName({
              userId: item.userId,
              isBot: item.isBot,
              card: item.sender?.card,
              nickname: item.sender?.nickname,
            }),
          ]);
          const text = mentionEnriched
            ? renderSegmentsText(item.parsed.segments, item.botQQ, botName)
            : item.parsed.text;

          return {
            raw: item.raw,
            sentAt: item.sentAt,
            input: {
              kind,
              chatId,
              onebotMessageId: item.onebotMessageId,
              userId: item.userId,
              senderName,
              text,
              segments: item.parsed.segments,
              replyToMessageId: item.parsed.replyToMessageId,
              isBot: item.isBot,
              mentionedBot: item.parsed.mentionedBot,
              sentAt: item.sentAt,
            } satisfies CaptureMessageInput,
          };
        }),
      ),
    ]);

    const { imported } = await this.#store.messages.captureBatch(
      prepared.map((p) => p.input),
    );

    let oldestSentAt: number | null = null;
    let newestSentAt: number | null = null;
    let oldestCursor: string | null = null;

    for (const item of prepared) {
      if (oldestSentAt === null || item.sentAt < oldestSentAt) {
        oldestSentAt = item.sentAt;
        oldestCursor = String(item.raw.message_seq ?? item.raw.message_id);
      }

      if (newestSentAt === null || item.sentAt > newestSentAt) {
        newestSentAt = item.sentAt;
      }
    }

    return { imported, oldestSentAt, newestSentAt, oldestCursor };
  }
}
