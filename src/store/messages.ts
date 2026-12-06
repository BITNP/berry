import type {
  ChatKey,
  ChatKind,
  MessageRecord,
  OneBotSegment,
} from "../types.ts";
import { makeChatKey } from "../utils/chat-key.ts";
import type { EventBus } from "../utils/logger.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import { SqlWhere, mapRow, placeholders } from "./db.ts";

const decodeMessage = (row: SqlRow): MessageRecord =>
  mapRow<MessageRecord>(row, {
    bool: ["is_bot", "mentioned_bot", "quoted_bot"],
    json: { segments_json: "segments" },
  });

export interface CaptureMessageInput {
  kind: ChatKind;
  chatId: string;
  onebotMessageId: string;
  userId: string;
  senderName: string;
  text: string;
  segments: OneBotSegment[];
  replyToMessageId: string | null;
  isBot: boolean;
  mentionedBot: boolean;
  sentAt: number;
  receivedAt?: number;
}

export class MessagesStore {
  #db: BerryDatabase;
  #events: EventBus;

  constructor(database: BerryDatabase, events: EventBus) {
    this.#db = database;
    this.#events = events;
  }

  public async capture(
    input: CaptureMessageInput,
  ): Promise<{ message: MessageRecord; created: boolean }> {
    const chatKey = makeChatKey(input.kind, input.chatId);
    const result = this.#db.tx(() =>
      this.#captureInTx(chatKey, input, input.receivedAt ?? Date.now()),
    );

    if (result.created) {
      this.#events.emit({
        type: "message_update",
        data: { chatKey, messageId: result.message.id },
      });
    }

    return result;
  }

  public async captureBatch(
    inputs: readonly CaptureMessageInput[],
  ): Promise<{ imported: number }> {
    if (inputs.length === 0) {
      return { imported: 0 };
    }

    const now = Date.now();
    const touched = new Set<ChatKey>();
    let imported = 0;

    this.#db.tx(() => {
      for (const input of inputs) {
        const chatKey = makeChatKey(input.kind, input.chatId);

        if (
          this.#captureInTx(chatKey, input, input.receivedAt ?? now).created
        ) {
          imported++;
          touched.add(chatKey);
        }
      }
    });

    for (const chatKey of touched) {
      this.#events.emit({
        type: "message_update",
        data: { chatKey, messageId: null },
      });
    }

    return { imported };
  }

  public async get(id: number): Promise<MessageRecord | null> {
    const row = this.#db.get("SELECT * FROM messages WHERE id = ?", id);

    return row ? decodeMessage(row) : null;
  }

  public async getByIds(ids: number[]): Promise<MessageRecord[]> {
    if (ids.length === 0) {
      return [];
    }

    return this.#db
      .all(
        `SELECT * FROM messages WHERE id IN (${placeholders(ids.length)}) ORDER BY sent_at ASC, id ASC`,
        ...ids,
      )
      .map(decodeMessage);
  }

  public async oldest(chatKey: string): Promise<MessageRecord | null> {
    const row = this.#db.get(
      "SELECT * FROM messages WHERE chat_key = ? ORDER BY sent_at ASC, id ASC LIMIT 1",
      chatKey,
    );

    return row ? decodeMessage(row) : null;
  }

  public async oldestGatewayMessage(
    chatKey: string,
  ): Promise<MessageRecord | null> {
    const row = this.#db.get(
      `SELECT * FROM messages WHERE chat_key = ? AND onebot_message_id != '0'
       AND ((onebot_message_id GLOB '[0-9]*' AND onebot_message_id NOT GLOB '*[^0-9]*')
         OR (onebot_message_id GLOB '-[0-9]*' AND substr(onebot_message_id, 2) NOT GLOB '*[^0-9]*'))
       ORDER BY sent_at ASC, id ASC LIMIT 1`,
      chatKey,
    );

    return row ? decodeMessage(row) : null;
  }

  public async findByOnebotId(
    chatKey: string,
    onebotMessageId: string,
  ): Promise<MessageRecord | null> {
    const row = this.#db.get(
      "SELECT * FROM messages WHERE chat_key = ? AND onebot_message_id = ?",
      chatKey,
      onebotMessageId,
    );

    return row ? decodeMessage(row) : null;
  }

  public async findByOnebotIds(
    chatKey: string,
    onebotMessageIds: readonly string[],
  ): Promise<Map<string, MessageRecord>> {
    const unique = [...new Set(onebotMessageIds.filter(Boolean))];
    const map = new Map<string, MessageRecord>();

    if (unique.length === 0) {
      return map;
    }

    for (const row of this.#db.all(
      `SELECT * FROM messages WHERE chat_key = ? AND onebot_message_id IN (${placeholders(unique.length)})`,
      chatKey,
      ...unique,
    )) {
      const msg = decodeMessage(row);

      map.set(msg.onebotMessageId, msg);
    }

    return map;
  }

  public async markRecalled(
    chatKey: ChatKey,
    onebotMessageId: string,
    recalledAt: number,
  ): Promise<void> {
    const { changes } = this.#db.run(
      "UPDATE messages SET recalled_at = ? WHERE chat_key = ? AND onebot_message_id = ?",
      recalledAt,
      chatKey,
      onebotMessageId,
    );

    if (changes > 0) {
      this.#events.emit({
        type: "message_update",
        data: { chatKey, messageId: null },
      });
    }
  }

  public async recent(
    chatKey: string,
    limit: number,
    options: {
      beforeId?: number;
      afterId?: number;
      includeRecalled?: boolean;
    } = {},
  ): Promise<MessageRecord[]> {
    const w = new SqlWhere().eq("chat_key", chatKey);

    if (!options.includeRecalled) {
      w.add("recalled_at IS NULL");
    }

    this.#addBound(w, "<", options.beforeId);
    if (options.afterId !== undefined && options.afterId > 0) {
      this.#addBound(w, ">", options.afterId);
    }

    return this.#db
      .all(
        `SELECT * FROM messages ${w.sql()} ORDER BY sent_at DESC, id DESC LIMIT ?`,
        ...w.params,
        Math.max(1, limit),
      )
      .reverse()
      .map(decodeMessage);
  }

  public async maxId(): Promise<number> {
    return Number(
      this.#db.get<{ max_id: number }>(
        "SELECT COALESCE(MAX(id), 0) AS max_id FROM messages",
      )?.max_id ?? 0,
    );
  }

  public async recentSenderIds(limit = 500): Promise<string[]> {
    return this.#db
      .all<{ user_id: string }>(
        "SELECT user_id FROM messages WHERE is_bot = 0 GROUP BY user_id ORDER BY MAX(id) DESC LIMIT ?",
        Math.max(1, limit),
      )
      .map((r) => r.user_id)
      .filter(Boolean);
  }

  public async countUserMessagesSince(
    chatKey: string,
    startTimeMs: number,
    endTimeMs: number,
  ): Promise<number> {
    return Number(
      this.#db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM messages WHERE chat_key = ? AND is_bot = 0 AND recalled_at IS NULL AND sent_at >= ? AND sent_at < ? AND trim(text) != ''",
        chatKey,
        startTimeMs,
        endTimeMs,
      )?.count ?? 0,
    );
  }

  public async search(
    chatKey: string,
    options: {
      query?: string;
      regex?: boolean;
      userId?: string;
      startTimeMs?: number;
      endTimeMs?: number;
      limit?: number;
      beforeId?: number;
    } = {},
  ): Promise<MessageRecord[]> {
    const w = new SqlWhere().eq("chat_key", chatKey).add("recalled_at IS NULL");

    this.#addBound(w, "<", options.beforeId);
    if (options.userId) {
      w.eq("user_id", options.userId);
    }

    if (options.startTimeMs !== undefined) {
      w.add("sent_at >= ?", options.startTimeMs);
    }

    if (options.endTimeMs !== undefined) {
      w.add("sent_at < ?", options.endTimeMs);
    }

    if (options.query) {
      if (options.regex) {
        try {
          new RegExp(options.query, "i");
        } catch (error) {
          throw new Error(
            `无效的正则表达式：${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }

        w.add(
          "(matches_regex(text, ?) = 1 OR matches_regex(sender_name, ?) = 1)",
          options.query,
          options.query,
        );
      } else {
        w.add(
          "(contains_text(text, ?) = 1 OR contains_text(sender_name, ?) = 1)",
          options.query,
          options.query,
        );
      }
    }

    return this.#db
      .all(
        `SELECT * FROM messages ${w.sql()} ORDER BY sent_at DESC, id DESC LIMIT ?`,
        ...w.params,
        Math.min(500, Math.max(1, options.limit ?? 80)),
      )
      .reverse()
      .map(decodeMessage);
  }

  public async expandContext(
    chatKey: string,
    matches: MessageRecord[],
    contextLines: number,
  ): Promise<MessageRecord[]> {
    const radius = Math.min(10, Math.max(0, Math.floor(contextLines)));

    if (radius === 0 || matches.length === 0) {
      return matches;
    }

    const merged = new Map<number, MessageRecord>(
      matches.map((m) => [m.id, m]),
    );
    const beforeSql =
      "SELECT * FROM messages WHERE chat_key = ? AND recalled_at IS NULL AND (sent_at < ? OR (sent_at = ? AND id < ?)) ORDER BY sent_at DESC, id DESC LIMIT ?";
    const afterSql =
      "SELECT * FROM messages WHERE chat_key = ? AND recalled_at IS NULL AND (sent_at > ? OR (sent_at = ? AND id > ?)) ORDER BY sent_at ASC, id ASC LIMIT ?";

    for (const a of matches) {
      for (const row of [
        ...this.#db.all(beforeSql, chatKey, a.sentAt, a.sentAt, a.id, radius),
        ...this.#db.all(afterSql, chatKey, a.sentAt, a.sentAt, a.id, radius),
      ]) {
        const id = Number(row.id);

        if (!merged.has(id)) {
          merged.set(id, decodeMessage(row));
        }
      }
    }

    return [...merged.values()].sort(
      (a, b) => a.sentAt - b.sentAt || a.id - b.id,
    );
  }

  public async listKnownUsers(
    limit = 300,
  ): Promise<{ userId: string; name: string }[]> {
    return this.#db
      .all<{ user_id: string; sender_name: string }>(
        `SELECT m.user_id, m.sender_name FROM messages m
         INNER JOIN (SELECT user_id, MAX(id) AS max_id FROM messages WHERE is_bot = 0 AND user_id != '' GROUP BY user_id) l
           ON m.id = l.max_id
         ORDER BY m.sent_at DESC, m.id DESC LIMIT ?`,
        Math.min(500, Math.max(1, limit)),
      )
      .map((r) => ({ userId: r.user_id, name: r.sender_name.trim() }));
  }

  public async latestSenderNames(
    chatKey: string,
    userIds: string[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(userIds.filter((id) => id && id !== "unknown"))];
    const names = new Map<string, string>();

    if (unique.length === 0) {
      return names;
    }

    for (const row of this.#db.all<{ user_id: string; sender_name: string }>(
      `SELECT m.user_id, m.sender_name FROM messages m
       INNER JOIN (SELECT user_id, MAX(id) AS max_id FROM messages WHERE chat_key = ? AND is_bot = 0 AND trim(sender_name) != '' AND user_id IN (${placeholders(unique.length)}) GROUP BY user_id) l
         ON m.id = l.max_id`,
      chatKey,
      ...unique,
    )) {
      names.set(row.user_id, row.sender_name.trim());
    }

    const missing = unique.filter((id) => !names.has(id));

    if (missing.length > 0) {
      for (const row of this.#db.all<{ user_id: string; sender_name: string }>(
        `SELECT m.user_id, m.sender_name FROM messages m
         INNER JOIN (SELECT user_id, MAX(id) AS max_id FROM messages WHERE is_bot = 0 AND trim(sender_name) != '' AND user_id IN (${placeholders(missing.length)}) GROUP BY user_id) l
           ON m.id = l.max_id`,
        ...missing,
      )) {
        names.set(row.user_id, row.sender_name.trim());
      }
    }

    return names;
  }

  public async findBotRepliesTo(
    chatKey: string,
    onebotMessageIds: string[],
  ): Promise<MessageRecord[]> {
    const unique = [...new Set(onebotMessageIds.filter(Boolean))];

    if (unique.length === 0) {
      return [];
    }

    return this.#db
      .all(
        `SELECT * FROM messages WHERE chat_key = ? AND is_bot = 1 AND reply_to_message_id IN (${placeholders(unique.length)}) ORDER BY sent_at ASC, id ASC`,
        chatKey,
        ...unique,
      )
      .map(decodeMessage);
  }

  public async recentByUser(
    userId: string,
    limit = 40,
  ): Promise<MessageRecord[]> {
    const clean = userId.trim();

    if (!clean) {
      return [];
    }

    return this.#db
      .all(
        "SELECT * FROM messages WHERE user_id = ? AND is_bot = 0 AND recalled_at IS NULL ORDER BY sent_at DESC, id DESC LIMIT ?",
        clean,
        Math.min(100, Math.max(1, limit)),
      )
      .map(decodeMessage)
      .reverse();
  }

  public async activeUsersSince(
    sinceMs: number,
    minMessages: number,
    limit = 20,
  ): Promise<{ userId: string; displayName: string; count: number }[]> {
    return this.#db
      .all<{ user_id: string; sender_name: string; cnt: number }>(
        `SELECT user_id, MAX(sender_name) AS sender_name, COUNT(*) AS cnt FROM messages
         WHERE is_bot = 0 AND recalled_at IS NULL AND user_id != '' AND sent_at >= ?
         GROUP BY user_id HAVING COUNT(*) >= ? ORDER BY cnt DESC LIMIT ?`,
        sinceMs,
        Math.max(1, minMessages),
        Math.max(1, limit),
      )
      .map((r) => ({
        userId: r.user_id,
        displayName: r.sender_name.trim(),
        count: Number(r.cnt),
      }));
  }

  #captureInTx(
    chatKey: ChatKey,
    input: CaptureMessageInput,
    receivedAt: number,
  ): { message: MessageRecord; created: boolean } {
    const existing = this.#db.get(
      "SELECT * FROM messages WHERE chat_key = ? AND onebot_message_id = ?",
      chatKey,
      input.onebotMessageId,
    );

    if (existing) {
      return { message: decodeMessage(existing), created: false };
    }

    const quotedBot = input.replyToMessageId
      ? Boolean(
          this.#db.get<{ is_bot: number }>(
            "SELECT is_bot FROM messages WHERE chat_key = ? AND onebot_message_id = ?",
            chatKey,
            input.replyToMessageId,
          )?.is_bot,
        )
      : false;

    const row = this.#db.get(
      `INSERT INTO messages (chat_key, kind, chat_id, onebot_message_id, user_id, sender_name, text, segments_json, reply_to_message_id, is_bot, mentioned_bot, quoted_bot, recalled_at, sent_at, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?) RETURNING *`,
      chatKey,
      input.kind,
      input.chatId,
      input.onebotMessageId,
      input.userId,
      input.senderName,
      input.text,
      JSON.stringify(input.segments),
      input.replyToMessageId,
      Number(input.isBot),
      Number(input.mentionedBot),
      Number(quotedBot),
      input.sentAt,
      receivedAt,
    )!;

    return { message: decodeMessage(row), created: true };
  }

  #addBound(w: SqlWhere, op: "<" | ">", anchorId?: number): void {
    if (anchorId === undefined) {
      return;
    }

    const a = this.#db.get<{ id: number; sent_at: number }>(
      "SELECT id, sent_at FROM messages WHERE id = ?",
      anchorId,
    );

    if (a) {
      w.add(
        `(sent_at ${op} ? OR (sent_at = ? AND id ${op} ?))`,
        a.sent_at,
        a.sent_at,
        a.id,
      );
    } else {
      w.add(`id ${op} ?`, anchorId);
    }
  }
}
