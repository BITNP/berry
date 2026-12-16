import type { ChatKey, MessageAssetRecord } from "../types.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import { SqlWhere, buildSet, mapRow, placeholders } from "./db.ts";

const decodeAsset = (row: SqlRow): MessageAssetRecord =>
  mapRow<MessageAssetRecord>(row);

export interface CreateAssetInput {
  messageId: number;
  chatKey: ChatKey;
  kind: MessageAssetRecord["kind"];
  rawUrl: string;
  filePath?: string | null;
  mimeType?: string;
  sha256?: string;
  transcript?: string | null;
  status?: MessageAssetRecord["status"];
}

export class AssetsStore {
  #db: BerryDatabase;

  constructor(database: BerryDatabase) {
    this.#db = database;
  }

  public async create(input: CreateAssetInput): Promise<MessageAssetRecord> {
    return this.#insertOne(input, Date.now());
  }

  public async createMany(
    inputs: readonly CreateAssetInput[],
  ): Promise<MessageAssetRecord[]> {
    if (inputs.length === 0) {
      return [];
    }

    const now = Date.now();

    return this.#db.tx(() =>
      inputs.map((input) => this.#insertOne(input, now)),
    );
  }

  public async get(id: number): Promise<MessageAssetRecord | null> {
    const row = this.#db.get("SELECT * FROM message_assets WHERE id = ?", id);

    return row ? decodeAsset(row) : null;
  }

  public async listForMessage(
    messageId: number,
  ): Promise<MessageAssetRecord[]> {
    return this.#db
      .all(
        "SELECT * FROM message_assets WHERE message_id = ? ORDER BY id ASC",
        messageId,
      )
      .map(decodeAsset);
  }

  public async listForMessages(
    messageIds: number[],
  ): Promise<Map<number, MessageAssetRecord[]>> {
    const map = new Map<number, MessageAssetRecord[]>();

    if (messageIds.length === 0) {
      return map;
    }

    for (const row of this.#db.all(
      `SELECT * FROM message_assets WHERE message_id IN (${placeholders(messageIds.length)}) ORDER BY id ASC`,
      ...messageIds,
    )) {
      const asset = decodeAsset(row);
      const list = map.get(asset.messageId);

      if (list) {
        list.push(asset);
      } else {
        map.set(asset.messageId, [asset]);
      }
    }

    return map;
  }

  public async findReadyBySha256(
    sha256: string,
  ): Promise<MessageAssetRecord | null> {
    if (!sha256) {
      return null;
    }

    const row = this.#db.get(
      "SELECT * FROM message_assets WHERE sha256 = ? AND status = 'ready' AND transcript IS NOT NULL ORDER BY id DESC LIMIT 1",
      sha256,
    );

    return row ? decodeAsset(row) : null;
  }

  public async markReady(
    id: number,
    patch: {
      filePath?: string | null;
      mimeType?: string;
      sha256?: string;
      transcript: string;
    },
  ): Promise<MessageAssetRecord | null> {
    const set = buildSet(
      {
        file_path: patch.filePath,
        mime_type: patch.mimeType,
        sha256: patch.sha256,
        transcript: patch.transcript,
        updated_at: Date.now(),
      },
      ["status = 'ready'", "error = NULL"],
    );
    const row = this.#db.get(
      `UPDATE message_assets SET ${set.sql} WHERE id = ? RETURNING *`,
      ...set.params,
      id,
    );

    return row ? decodeAsset(row) : null;
  }

  public async markFailed(id: number, error: string): Promise<void> {
    this.#db.run(
      "UPDATE message_assets SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
      error,
      Date.now(),
      id,
    );
  }

  public async listFailed(
    filter: { chatKey?: string; limit?: number } = {},
  ): Promise<MessageAssetRecord[]> {
    const w = new SqlWhere()
      .add("status = 'failed'")
      .eq("chat_key", filter.chatKey);

    return this.#db
      .all(
        `SELECT * FROM message_assets ${w.sql()} ORDER BY updated_at DESC, id DESC LIMIT ?`,
        ...w.params,
        Math.min(200, Math.max(1, filter.limit ?? 60)),
      )
      .map(decodeAsset);
  }

  #insertOne(input: CreateAssetInput, now: number): MessageAssetRecord {
    return decodeAsset(
      this.#db.get(
        `INSERT INTO message_assets (message_id, chat_key, kind, raw_url, file_path, mime_type, sha256, transcript, status, error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?) RETURNING *`,
        input.messageId,
        input.chatKey,
        input.kind,
        input.rawUrl,
        input.filePath ?? null,
        input.mimeType ?? "",
        input.sha256 ?? "",
        input.transcript ?? null,
        input.status ?? "pending",
        now,
      )!,
    );
  }
}

export interface ReactionAggregate {
  emojiId: string;
  emojiName: string;
  count: number;
  userIds: string[];
}

export class ReactionsStore {
  #db: BerryDatabase;

  constructor(database: BerryDatabase) {
    this.#db = database;
  }

  public async apply(input: {
    chatKey: ChatKey;
    onebotMessageId: string;
    emojiId: string;
    emojiName: string;
    userId: string;
    set: boolean;
  }): Promise<void> {
    if (input.set) {
      this.#db.run(
        `INSERT INTO message_reactions (chat_key, onebot_message_id, emoji_id, emoji_name, user_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (chat_key, onebot_message_id, emoji_id, user_id)
         DO UPDATE SET emoji_name = excluded.emoji_name, updated_at = excluded.updated_at`,
        input.chatKey,
        input.onebotMessageId,
        input.emojiId,
        input.emojiName,
        input.userId,
        Date.now(),
      );
    } else {
      this.#db.run(
        "DELETE FROM message_reactions WHERE chat_key = ? AND onebot_message_id = ? AND emoji_id = ? AND user_id = ?",
        input.chatKey,
        input.onebotMessageId,
        input.emojiId,
        input.userId,
      );
    }
  }

  public async observedEmojiIds(chatKey: ChatKey): Promise<Set<string>> {
    const rows = this.#db.all<{ emoji_id: string }>(
      "SELECT DISTINCT emoji_id FROM message_reactions WHERE chat_key = ?",
      chatKey,
    );

    return new Set(rows.map((r) => r.emoji_id));
  }

  public async aggregateForMessages(
    chatKey: ChatKey,
    onebotMessageIds: string[],
  ): Promise<Map<string, ReactionAggregate[]>> {
    const result = new Map<string, ReactionAggregate[]>();

    if (onebotMessageIds.length === 0) {
      return result;
    }

    const perMsg = new Map<string, Map<string, ReactionAggregate>>();

    for (const row of this.#db.all<{
      onebot_message_id: string;
      emoji_id: string;
      emoji_name: string;
      user_id: string;
    }>(
      `SELECT onebot_message_id, emoji_id, emoji_name, user_id FROM message_reactions
       WHERE chat_key = ? AND onebot_message_id IN (${placeholders(onebotMessageIds.length)})
       ORDER BY updated_at ASC`,
      chatKey,
      ...onebotMessageIds,
    )) {
      let emojiMap = perMsg.get(row.onebot_message_id);

      if (!emojiMap) {
        emojiMap = new Map();
        perMsg.set(row.onebot_message_id, emojiMap);
      }

      const existing = emojiMap.get(row.emoji_id);

      if (existing) {
        existing.count++;
        existing.userIds.push(row.user_id);
      } else {
        emojiMap.set(row.emoji_id, {
          emojiId: row.emoji_id,
          emojiName: row.emoji_name,
          count: 1,
          userIds: [row.user_id],
        });
      }
    }

    for (const [msgId, emojiMap] of perMsg) {
      result.set(msgId, [...emojiMap.values()]);
    }

    return result;
  }
}
