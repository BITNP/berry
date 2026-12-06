import type { SQLInputValue } from "node:sqlite";

import type {
  JargonRecord,
  JargonStatus,
  MemberImpressionRecord,
  MemoryRecord,
  MemoryScope,
} from "../types.ts";
import type { EventBus } from "../utils/logger.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import {
  SqlWhere,
  buildSet,
  mapRow,
  normalizeTagList,
  placeholders,
} from "./db.ts";

function decodeMemory(row: SqlRow): MemoryRecord {
  const m = mapRow<MemoryRecord>(row);

  return { ...m, expiresAt: m.expiresAt ?? null };
}

const normalizeOwner = (scope: MemoryScope, ownerId: string): string =>
  scope === "global" ? "global" : ownerId;

export interface MemoryIndexItem {
  key: string;
  summary: string;
}

export interface MemoryIndexResult {
  global: MemoryIndexItem[];
  chat: MemoryIndexItem[];
  user: MemoryIndexItem[];
  users: Record<string, MemoryIndexItem[]>;
}

export class MemoriesStore {
  #db: BerryDatabase;
  #events: EventBus;

  constructor(database: BerryDatabase, events: EventBus) {
    this.#db = database;
    this.#events = events;
  }

  public async index(
    chatKey: string,
    userIds?: string | readonly string[],
  ): Promise<MemoryIndexResult> {
    const uids =
      typeof userIds === "string"
        ? userIds
          ? [userIds]
          : []
        : [...new Set((userIds ?? []).filter(Boolean))];
    const scopeOr = [
      "(scope = 'global' AND owner_id = 'global')",
      "(scope = 'chat' AND owner_id = ?)",
    ];
    const params: SQLInputValue[] = [chatKey];

    if (uids.length > 0) {
      scopeOr.push(
        `(scope = 'user' AND owner_id IN (${placeholders(uids.length)}))`,
      );
      params.push(...uids);
    }

    const global: MemoryIndexItem[] = [];
    const chat: MemoryIndexItem[] = [];
    const users: Record<string, MemoryIndexItem[]> = Object.fromEntries(
      uids.map((u) => [u, []]),
    );

    for (const r of this.#db.all<{
      scope: string;
      owner_id: string;
      key: string;
      summary: string;
    }>(
      `SELECT scope, owner_id, key, summary FROM memories
       WHERE (${scopeOr.join(" OR ")}) AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY updated_at DESC`,
      ...params,
      Date.now(),
    )) {
      const item = { key: r.key, summary: r.summary };

      if (r.scope === "global") {
        global.push(item);
      } else if (r.scope === "chat") {
        chat.push(item);
      } else if (r.scope === "user") {
        (users[r.owner_id] ??= []).push(item);
      }
    }

    return { global, chat, user: uids[0] ? (users[uids[0]] ?? []) : [], users };
  }

  public async get(
    scope: MemoryScope,
    ownerId: string,
    key: string,
  ): Promise<MemoryRecord | null> {
    const row = this.#db.get(
      "SELECT * FROM memories WHERE scope = ? AND owner_id = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?)",
      scope,
      normalizeOwner(scope, ownerId),
      key,
      Date.now(),
    );

    return row ? decodeMemory(row) : null;
  }

  public async list(filters?: {
    scope?: MemoryScope;
    ownerId?: string;
    includeExpired?: boolean;
  }): Promise<MemoryRecord[]> {
    const w = new SqlWhere()
      .eq("scope", filters?.scope)
      .eq("owner_id", filters?.ownerId);

    if (!filters?.includeExpired) {
      w.add("(expires_at IS NULL OR expires_at > ?)", Date.now());
    }

    return this.#db
      .all(
        `SELECT * FROM memories ${w.sql()} ORDER BY updated_at DESC`,
        ...w.params,
      )
      .map(decodeMemory);
  }

  public async upsert(input: {
    scope: MemoryScope;
    ownerId: string;
    key: string;
    summary: string;
    content: string;
    sourceMessageId?: number | null;
    expiresAt?: number | null;
  }): Promise<MemoryRecord> {
    const record = decodeMemory(
      this.#db.get(
        `INSERT INTO memories (scope, owner_id, key, summary, content, source_message_id, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (scope, owner_id, key) DO UPDATE SET
           summary = excluded.summary, content = excluded.content, source_message_id = excluded.source_message_id,
           expires_at = excluded.expires_at, updated_at = excluded.updated_at
         RETURNING *`,
        input.scope,
        normalizeOwner(input.scope, input.ownerId),
        input.key,
        input.summary,
        input.content,
        input.sourceMessageId ?? null,
        input.expiresAt ?? null,
        Date.now(),
      )!,
    );

    this.#events.emit({
      type: "memory_update",
      data: { scope: record.scope, ownerId: record.ownerId, key: record.key },
    });

    return record;
  }

  public async purgeExpired(now = Date.now()): Promise<number> {
    const deleted = this.#db.run(
      "DELETE FROM memories WHERE expires_at IS NOT NULL AND expires_at <= ?",
      now,
    ).changes;

    if (deleted > 0) {
      this.#events.emit({
        type: "memory_update",
        data: { scope: "global", ownerId: "global", key: "*" },
      });
    }

    return deleted;
  }

  public async remove(
    scope: MemoryScope,
    ownerId: string,
    key: string,
  ): Promise<boolean> {
    const owner = normalizeOwner(scope, ownerId);
    const deleted =
      this.#db.run(
        "DELETE FROM memories WHERE scope = ? AND owner_id = ? AND key = ?",
        scope,
        owner,
        key,
      ).changes > 0;

    if (deleted) {
      this.#events.emit({
        type: "memory_update",
        data: { scope, ownerId: owner, key },
      });
    }

    return deleted;
  }
}

const decodeJargon = (row: SqlRow): JargonRecord => ({
  ...mapRow<JargonRecord>(row, {
    strArray: { aliases_json: "aliases" },
    omit: ["chat_key"],
  }),
  source: row.source === "auto" ? "auto" : "manual",
});

export class JargonStore {
  #db: BerryDatabase;

  constructor(database: BerryDatabase) {
    this.#db = database;
  }

  public async list(filters?: {
    status?: JargonStatus;
    search?: string;
  }): Promise<JargonRecord[]> {
    const w = new SqlWhere().eq("status", filters?.status);
    const decoded = this.#db
      .all(
        `SELECT * FROM jargon_entries ${w.sql()} ORDER BY status DESC, updated_at DESC`,
        ...w.params,
      )
      .map(decodeJargon);
    const kw = filters?.search?.trim().toLowerCase() ?? "";

    return kw
      ? decoded.filter(
          (i) =>
            i.term.toLowerCase().includes(kw) ||
            i.meaning.toLowerCase().includes(kw) ||
            i.aliases.some((a) => a.toLowerCase().includes(kw)),
        )
      : decoded;
  }

  public async get(id: number): Promise<JargonRecord | null> {
    const row = this.#db.get("SELECT * FROM jargon_entries WHERE id = ?", id);

    return row ? decodeJargon(row) : null;
  }

  public async upsert(input: {
    term: string;
    aliases?: string[];
    meaning: string;
    status?: JargonStatus;
    source?: "manual" | "auto";
  }): Promise<JargonRecord> {
    const term = input.term.trim().slice(0, 48);
    const meaning = input.meaning.trim().slice(0, 240);

    if (!term || !meaning) {
      throw new Error("词条和释义均不能为空");
    }

    const aliasesJson = JSON.stringify(normalizeTagList(input.aliases, 40));
    const status: JargonStatus = input.status ?? "approved";
    const source = input.source ?? "manual";
    const now = Date.now();

    return this.#db.tx(() => {
      const matched = this.#db.get<{ id: number }>(
        "SELECT id FROM jargon_entries WHERE lower(trim(term)) = ? LIMIT 1",
        term.toLowerCase(),
      );

      if (matched) {
        return decodeJargon(
          this.#db.get(
            "UPDATE jargon_entries SET chat_key = 'global', term = ?, aliases_json = ?, meaning = ?, status = ?, source = ?, updated_at = ? WHERE id = ? RETURNING *",
            term,
            aliasesJson,
            meaning,
            status,
            source,
            now,
            matched.id,
          )!,
        );
      }

      return decodeJargon(
        this.#db.get(
          "INSERT INTO jargon_entries (chat_key, term, aliases_json, meaning, status, source, created_at, updated_at) VALUES ('global', ?, ?, ?, ?, ?, ?, ?) RETURNING *",
          term,
          aliasesJson,
          meaning,
          status,
          source,
          now,
          now,
        )!,
      );
    });
  }

  public async insertIfAbsent(input: {
    term: string;
    aliases?: string[];
    meaning: string;
    status?: JargonStatus;
    source?: "manual" | "auto";
  }): Promise<boolean> {
    const term = input.term.trim().slice(0, 48);
    const meaning = input.meaning.trim().slice(0, 240);

    if (!term || !meaning) {
      return false;
    }

    const now = Date.now();

    return this.#db.tx(() => {
      if (
        this.#db.get(
          "SELECT 1 FROM jargon_entries WHERE lower(trim(term)) = ? LIMIT 1",
          term.toLowerCase(),
        )
      ) {
        return false;
      }

      return (
        this.#db.run(
          "INSERT OR IGNORE INTO jargon_entries (chat_key, term, aliases_json, meaning, status, source, created_at, updated_at) VALUES ('global', ?, ?, ?, ?, ?, ?, ?)",
          term,
          JSON.stringify(normalizeTagList(input.aliases, 40)),
          meaning,
          input.status ?? "pending",
          input.source ?? "auto",
          now,
          now,
        ).changes > 0
      );
    });
  }

  public async update(
    id: number,
    patch: {
      term?: string;
      aliases?: string[];
      meaning?: string;
      status?: JargonStatus;
    },
  ): Promise<JargonRecord | null> {
    const set = buildSet(
      {
        term: patch.term?.trim().slice(0, 48),
        aliases_json:
          patch.aliases === undefined
            ? undefined
            : JSON.stringify(normalizeTagList(patch.aliases, 40)),
        meaning: patch.meaning?.trim().slice(0, 240),
        status: patch.status,
        updated_at: Date.now(),
      },
      ["chat_key = 'global'"],
    );
    const row = this.#db.get(
      `UPDATE jargon_entries SET ${set.sql} WHERE id = ? RETURNING *`,
      ...set.params,
      id,
    );

    return row ? decodeJargon(row) : null;
  }

  public async remove(id: number): Promise<boolean> {
    return (
      this.#db.run("DELETE FROM jargon_entries WHERE id = ?", id).changes > 0
    );
  }

  public async matchInText(
    text: string,
    limit = 8,
  ): Promise<{ term: string; meaning: string }[]> {
    const haystack = text.toLowerCase();

    if (!haystack.trim()) {
      return [];
    }

    const seen = new Set<string>();
    const matched: { term: string; meaning: string }[] = [];

    for (const row of this.#db.all(
      "SELECT * FROM jargon_entries WHERE status = 'approved' ORDER BY updated_at DESC",
    )) {
      const item = decodeJargon(row);
      const termKey = item.term.toLowerCase();

      if (seen.has(termKey)) {
        continue;
      }

      const words = [item.term, ...item.aliases]
        .map((w) => w.trim().toLowerCase())
        .filter((w) => w.length >= 2);

      if (words.some((w) => haystack.includes(w))) {
        seen.add(termKey);
        matched.push({ term: item.term, meaning: item.meaning });
        if (matched.length >= limit) {
          break;
        }
      }
    }

    return matched;
  }
}

const decodeImpression = (row: SqlRow): MemberImpressionRecord => ({
  ...mapRow<MemberImpressionRecord>(row, { bool: ["locked"] }),
  source: row.source === "auto" ? "auto" : "manual",
});

export class ImpressionsStore {
  #db: BerryDatabase;

  constructor(database: BerryDatabase) {
    this.#db = database;
  }

  public async list(filters?: {
    search?: string;
  }): Promise<MemberImpressionRecord[]> {
    const decoded = this.#db
      .all("SELECT * FROM member_impressions ORDER BY updated_at DESC")
      .map(decodeImpression);
    const kw = filters?.search?.trim().toLowerCase() ?? "";

    return kw
      ? decoded.filter(
          (i) =>
            i.userId.includes(kw) ||
            i.displayName.toLowerCase().includes(kw) ||
            i.impression.toLowerCase().includes(kw),
        )
      : decoded;
  }

  public async get(userId: string): Promise<MemberImpressionRecord | null> {
    const clean = userId.trim();
    const row = clean
      ? this.#db.get(
          "SELECT * FROM member_impressions WHERE user_id = ?",
          clean,
        )
      : undefined;

    return row ? decodeImpression(row) : null;
  }

  public async getMany(
    userIds: readonly string[],
  ): Promise<Map<string, MemberImpressionRecord>> {
    const unique = [...new Set(userIds.map((id) => id.trim()).filter(Boolean))];
    const map = new Map<string, MemberImpressionRecord>();

    if (unique.length === 0) {
      return map;
    }

    for (const row of this.#db.all(
      `SELECT * FROM member_impressions WHERE user_id IN (${placeholders(unique.length)})`,
      ...unique,
    )) {
      const rec = decodeImpression(row);

      map.set(rec.userId, rec);
    }

    return map;
  }

  public async upsert(input: {
    userId: string;
    displayName?: string;
    impression: string;
    source?: "manual" | "auto";
    locked?: boolean;
  }): Promise<MemberImpressionRecord> {
    const userId = input.userId.trim();
    const impression = input.impression.trim().slice(0, 120);

    if (!userId || !impression) {
      throw new Error("成员 QQ 号和印象内容均不能为空");
    }

    const source = input.source ?? "manual";
    const locked = input.locked ?? source === "manual";
    const setDisplay =
      input.displayName === undefined
        ? ""
        : "display_name = excluded.display_name, ";

    return decodeImpression(
      this.#db.get(
        `INSERT INTO member_impressions (user_id, display_name, impression, source, locked, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET
           ${setDisplay}impression = excluded.impression, source = excluded.source, locked = excluded.locked, updated_at = excluded.updated_at
         RETURNING *`,
        userId,
        input.displayName?.trim().slice(0, 64) ?? "",
        impression,
        source,
        Number(locked),
        Date.now(),
      )!,
    );
  }

  public async remove(userId: string): Promise<boolean> {
    const clean = userId.trim();

    return clean
      ? this.#db.run("DELETE FROM member_impressions WHERE user_id = ?", clean)
          .changes > 0
      : false;
  }
}
