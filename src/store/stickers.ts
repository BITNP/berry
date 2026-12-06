import type { StickerRecord, StickerStatus } from "../types.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import {
  SqlWhere,
  buildSet,
  mapRow,
  normalizeTagList,
  placeholders,
  uniquePositiveInts,
} from "./db.ts";

const decodeSticker = (row: SqlRow): StickerRecord =>
  mapRow<StickerRecord>(row, {
    bool: ["enabled"],
    strArray: { tags_json: "tags" },
  });

const normalizeReviewer = (raw?: string | null): string | null =>
  raw?.trim().slice(0, 64) || null;

export interface CollectStickerInput {
  sha256: string;
  filePath: string;
  mimeType: string;
  meaning: string;
  tags: string[];
  sourceChatKey: string;
  status: StickerStatus;
  enabled?: boolean;
  reviewedBy?: string | null;
  reviewedAt?: number | null;
}

export class StickersStore {
  #db: BerryDatabase;

  constructor(database: BerryDatabase) {
    this.#db = database;
  }

  public async count(): Promise<number> {
    return Number(
      this.#db.get<{ count: number }>("SELECT COUNT(*) AS count FROM stickers")
        ?.count ?? 0,
    );
  }

  public async get(id: number): Promise<StickerRecord | null> {
    const row = this.#db.get("SELECT * FROM stickers WHERE id = ?", id);

    return row ? decodeSticker(row) : null;
  }

  public async getMany(
    ids: readonly number[],
  ): Promise<Map<number, StickerRecord>> {
    const unique = uniquePositiveInts(ids);
    const map = new Map<number, StickerRecord>();

    if (unique.length === 0) {
      return map;
    }

    for (const row of this.#db.all(
      `SELECT * FROM stickers WHERE id IN (${placeholders(unique.length)})`,
      ...unique,
    )) {
      const rec = decodeSticker(row);

      map.set(rec.id, rec);
    }

    return map;
  }

  public async getBySha256(sha256: string): Promise<StickerRecord | null> {
    const row = this.#db.get("SELECT * FROM stickers WHERE sha256 = ?", sha256);

    return row ? decodeSticker(row) : null;
  }

  public async findByNormalizedMeaning(
    meaning: string,
  ): Promise<StickerRecord | null> {
    const target = meaning.replaceAll(/\s+/g, "").toLowerCase();

    if (target.length < 2) {
      return null;
    }

    for (const row of this.#db.all(
      "SELECT * FROM stickers ORDER BY updated_at DESC",
    )) {
      if (String(row.meaning).replaceAll(/\s+/g, "").toLowerCase() === target) {
        return decodeSticker(row);
      }
    }

    return null;
  }

  public async list(filters?: {
    status?: StickerStatus;
    enabled?: boolean;
    search?: string;
  }): Promise<StickerRecord[]> {
    const w = new SqlWhere()
      .eq("status", filters?.status)
      .eq(
        "enabled",
        filters?.enabled === undefined ? undefined : Number(filters.enabled),
      );
    const decoded = this.#db
      .all(
        `SELECT * FROM stickers ${w.sql()} ORDER BY status DESC, updated_at DESC`,
        ...w.params,
      )
      .map(decodeSticker);
    const kw = filters?.search?.trim().toLowerCase() ?? "";

    return kw
      ? decoded.filter(
          (i) =>
            i.meaning.toLowerCase().includes(kw) ||
            i.tags.some((t) => t.toLowerCase().includes(kw)) ||
            (i.reviewedBy?.toLowerCase().includes(kw) ?? false),
        )
      : decoded;
  }

  public collectIfAbsent(
    input: CollectStickerInput,
  ): Promise<{ record: StickerRecord; created: boolean }>;
  public collectIfAbsent(
    input: CollectStickerInput,
    options: { maxCount?: number },
  ): Promise<{
    record: StickerRecord | null;
    created: boolean;
    limitReached?: boolean;
  }>;
  public async collectIfAbsent(
    input: CollectStickerInput,
    options?: { maxCount?: number },
  ): Promise<{
    record: StickerRecord | null;
    created: boolean;
    limitReached?: boolean;
  }> {
    const now = Date.now();
    const reviewedBy =
      input.status === "approved" ? normalizeReviewer(input.reviewedBy) : null;
    const reviewedAt =
      input.status === "approved" && reviewedBy
        ? (input.reviewedAt ?? now)
        : null;

    return this.#db.tx(() => {
      const existing = this.#db.get(
        "SELECT * FROM stickers WHERE sha256 = ?",
        input.sha256,
      );

      if (existing) {
        return { record: decodeSticker(existing), created: false };
      }

      if (
        options?.maxCount !== undefined &&
        Number(
          this.#db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM stickers",
          )?.count ?? 0,
        ) >= options.maxCount
      ) {
        return { record: null, created: false, limitReached: true };
      }

      const inserted = this.#db.get(
        `INSERT OR IGNORE INTO stickers (sha256, file_path, mime_type, meaning, tags_json, source_chat_key, status, enabled, use_count, reviewed_by, reviewed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?) RETURNING *`,
        input.sha256,
        input.filePath,
        input.mimeType,
        input.meaning.trim().slice(0, 200),
        JSON.stringify(normalizeTagList(input.tags, 24)),
        input.sourceChatKey,
        input.status,
        Number(input.enabled ?? true),
        reviewedBy,
        reviewedAt,
        now,
        now,
      );

      if (inserted) {
        return { record: decodeSticker(inserted), created: true };
      }

      const fallback = this.#db.get(
        "SELECT * FROM stickers WHERE sha256 = ?",
        input.sha256,
      );

      return {
        record: fallback ? decodeSticker(fallback) : null,
        created: false,
      };
    });
  }

  public async update(
    id: number,
    patch: {
      meaning?: string;
      tags?: string[];
      status?: StickerStatus;
      enabled?: boolean;
      reviewedBy?: string | null;
      reviewedAt?: number | null;
    },
  ): Promise<StickerRecord | null> {
    const existing = this.#db.get<{ status: string }>(
      "SELECT status FROM stickers WHERE id = ?",
      id,
    );

    if (!existing) {
      return null;
    }

    const now = Date.now();
    const fields: Record<string, string | number | null | undefined> = {
      meaning: patch.meaning?.trim().slice(0, 200),
      tags_json:
        patch.tags === undefined
          ? undefined
          : JSON.stringify(normalizeTagList(patch.tags, 24)),
      status: patch.status,
      enabled: patch.enabled === undefined ? undefined : Number(patch.enabled),
      updated_at: now,
    };

    if (patch.status === "pending" && existing.status !== "pending") {
      fields.reviewed_by = null;
      fields.reviewed_at = null;
    } else if (patch.status === "approved" && existing.status !== "approved") {
      const reviewer = normalizeReviewer(patch.reviewedBy);

      fields.reviewed_by = reviewer;
      fields.reviewed_at = reviewer ? (patch.reviewedAt ?? now) : null;
    }

    const set = buildSet(fields);
    const row = this.#db.get(
      `UPDATE stickers SET ${set.sql} WHERE id = ? RETURNING *`,
      ...set.params,
      id,
    );

    return row ? decodeSticker(row) : null;
  }

  public async recordUsage(id: number): Promise<void> {
    this.#db.run(
      "UPDATE stickers SET use_count = use_count + 1, updated_at = ? WHERE id = ?",
      Date.now(),
      id,
    );
  }

  public async remove(id: number): Promise<boolean> {
    return this.#db.run("DELETE FROM stickers WHERE id = ?", id).changes > 0;
  }

  public async searchApproved(
    query = "",
    limit = 6,
  ): Promise<{
    total: number;
    libraryTotal: number;
    fallback: boolean;
    items: StickerRecord[];
  }> {
    const safeLimit = Math.min(24, Math.max(1, limit));
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/[\s,，、/|]+/)
      .filter(Boolean);

    if (tokens.length === 0) {
      const libraryTotal = Number(
        this.#db.get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM stickers WHERE status = 'approved' AND enabled = 1",
        )?.count ?? 0,
      );
      const items = this.#db
        .all(
          "SELECT * FROM stickers WHERE status = 'approved' AND enabled = 1 ORDER BY use_count ASC, updated_at DESC LIMIT ?",
          safeLimit,
        )
        .map(decodeSticker);

      return { total: libraryTotal, libraryTotal, fallback: false, items };
    }

    const all = this.#db
      .all(
        "SELECT * FROM stickers WHERE status = 'approved' AND enabled = 1 ORDER BY use_count ASC, updated_at DESC",
      )
      .map(decodeSticker);
    const scored = all
      .map((item) => {
        const tagText = item.tags.join(" ").toLowerCase();
        const meaningText = item.meaning.toLowerCase();
        const combined = `${tagText} ${meaningText}`;
        let score = 0;

        for (const token of tokens) {
          let hit = false;

          if (item.tags.some((t) => t.toLowerCase() === token)) {
            score += 6;
            hit = true;
          } else if (tagText.includes(token)) {
            score += 3;
            hit = true;
          }

          if (meaningText.includes(token)) {
            score += 3;
            hit = true;
          }

          if (!hit && token.length >= 2) {
            for (const ch of new Set(token.match(/\p{Script=Han}/gu))) {
              if (combined.includes(ch)) {
                score += 1;
              }
            }
          }
        }

        return { item, score };
      })
      .filter((e) => e.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.item.useCount - b.item.useCount ||
          b.item.updatedAt - a.item.updatedAt,
      );

    if (scored.length === 0 && all.length > 0) {
      return {
        total: 0,
        libraryTotal: all.length,
        fallback: true,
        items: all.slice(0, safeLimit),
      };
    }

    return {
      total: scored.length,
      libraryTotal: all.length,
      fallback: false,
      items: scored.slice(0, safeLimit).map((e) => e.item),
    };
  }
}
