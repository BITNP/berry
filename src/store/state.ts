import { randomBytes } from "node:crypto";

import type { EnvConfig } from "../config/env.ts";
import type { RuntimeSettings } from "../config/settings.ts";
import { parseSettings, seedSettingsFromEnv } from "../config/settings.ts";
import type { BerryPermissions } from "../identity/permissions.ts";
import type { ChatConfig, ChatKind, GroupTriggerMode } from "../types.ts";
import { makeChatKey, parseChatKey } from "../utils/chat-key.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import { buildSet, mapRow } from "./db.ts";

const decodeChat = (row: SqlRow): ChatConfig => ({
  ...mapRow<ChatConfig>(row, { bool: ["enabled"], omit: ["internal"] }),
  stylePrompt: String(row.style_prompt ?? ""),
});

export class ChatsStore {
  #db: BerryDatabase;
  #cache = new Map<string, ChatConfig>();

  constructor(database: BerryDatabase) {
    this.#db = database;
  }

  public async ensure(
    kind: ChatKind,
    chatId: string,
    defaults: {
      title?: string;
      enabled: boolean;
      triggerMode: GroupTriggerMode;
    },
  ): Promise<ChatConfig> {
    const chatKey = makeChatKey(kind, chatId);
    const cached = this.#cache.get(chatKey) ?? this.#read(chatKey);

    // Zero SQLite writes when chat already exists and doesn't need title backfill.
    if (cached && (cached.title || !defaults.title)) {
      return cached;
    }

    const now = Date.now();

    if (cached && defaults.title) {
      const updated = this.#db.get(
        "UPDATE chats SET title = ?, updated_at = ? WHERE chat_key = ? AND title = '' RETURNING *",
        defaults.title,
        now,
        chatKey,
      );
      const next = updated ? decodeChat(updated) : this.#read(chatKey)!;

      this.#cache.set(chatKey, next);

      return next;
    }

    this.#db.run(
      "INSERT OR IGNORE INTO chats (chat_key, kind, chat_id, title, enabled, trigger_mode, style_prompt, internal, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '', 0, ?, ?)",
      chatKey,
      kind,
      chatId,
      defaults.title ?? "",
      Number(defaults.enabled),
      defaults.triggerMode,
      now,
      now,
    );

    return this.#read(chatKey)!;
  }

  public async get(chatKey: string): Promise<ChatConfig | null> {
    return this.#read(chatKey);
  }

  public async list(): Promise<ChatConfig[]> {
    return this.#db
      .all("SELECT * FROM chats ORDER BY updated_at DESC")
      .map(decodeChat);
  }

  public async upsert(input: {
    kind: ChatKind;
    chatId: string;
    title?: string;
    enabled: boolean;
    triggerMode: GroupTriggerMode;
    stylePrompt?: string;
  }): Promise<ChatConfig> {
    const chatKey = makeChatKey(input.kind, input.chatId);
    const now = Date.now();
    const updates = [
      "enabled = excluded.enabled",
      "trigger_mode = excluded.trigger_mode",
      "updated_at = excluded.updated_at",
      ...(input.title === undefined ? [] : ["title = excluded.title"]),
      ...(input.stylePrompt === undefined
        ? []
        : ["style_prompt = excluded.style_prompt"]),
    ];
    const record = decodeChat(
      this.#db.get(
        `INSERT INTO chats (chat_key, kind, chat_id, title, enabled, trigger_mode, style_prompt, internal, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT (chat_key) DO UPDATE SET ${updates.join(", ")} RETURNING *`,
        chatKey,
        input.kind,
        input.chatId,
        input.title ?? "",
        Number(input.enabled),
        input.triggerMode,
        input.stylePrompt ?? "",
        now,
        now,
      )!,
    );

    this.#cache.set(chatKey, record);

    return record;
  }

  public async update(
    chatKey: string,
    patch: {
      title?: string;
      enabled?: boolean;
      triggerMode?: GroupTriggerMode;
      stylePrompt?: string;
    },
  ): Promise<ChatConfig> {
    if (!this.#read(chatKey)) {
      const parsed = parseChatKey(chatKey);

      return this.upsert({
        kind: parsed.kind,
        chatId: parsed.chatId,
        title: patch.title ?? "",
        enabled: patch.enabled ?? true,
        triggerMode: patch.triggerMode ?? "mention_only",
        stylePrompt: patch.stylePrompt ?? "",
      });
    }

    const set = buildSet({
      title: patch.title,
      enabled: patch.enabled === undefined ? undefined : Number(patch.enabled),
      trigger_mode: patch.triggerMode,
      style_prompt: patch.stylePrompt?.trim().slice(0, 600),
      updated_at: Date.now(),
    });
    const record = decodeChat(
      this.#db.get(
        `UPDATE chats SET ${set.sql} WHERE chat_key = ? RETURNING *`,
        ...set.params,
        chatKey,
      )!,
    );

    this.#cache.set(chatKey, record);

    return record;
  }

  #read(chatKey: string): ChatConfig | null {
    const row = this.#db.get("SELECT * FROM chats WHERE chat_key = ?", chatKey);

    if (!row) {
      this.#cache.delete(chatKey);

      return null;
    }

    const record = decodeChat(row);

    this.#cache.set(chatKey, record);

    return record;
  }
}

export class SettingsStore {
  #db: BerryDatabase;

  constructor(database: BerryDatabase) {
    this.#db = database;
  }

  public async loadOrSeed(env: EnvConfig): Promise<RuntimeSettings> {
    const row = this.#db.get<{ data_json: string }>(
      "SELECT data_json FROM settings WHERE id = 1",
    );

    return row
      ? parseSettings(JSON.parse(row.data_json))
      : this.save(seedSettingsFromEnv(env));
  }

  public async save(settings: RuntimeSettings): Promise<RuntimeSettings> {
    const validated = parseSettings(settings);

    this.#db.run(
      "INSERT INTO settings (id, data_json, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at",
      JSON.stringify(validated),
      Date.now(),
    );

    return validated;
  }
}

export class CursorsStore {
  #db: BerryDatabase;

  constructor(database: BerryDatabase) {
    this.#db = database;
  }

  public async get(name: string): Promise<string | null> {
    return (
      this.#db.get<{ value: string }>(
        "SELECT value FROM cursors WHERE name = ?",
        name,
      )?.value ?? null
    );
  }

  public async set(name: string, value: string): Promise<void> {
    this.setSync(name, value);
  }

  public setSync(name: string, value: string): void {
    this.#db.run(
      "INSERT INTO cursors (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      name,
      value,
      Date.now(),
    );
  }
}

export type AdminPermissions = BerryPermissions;

export interface AdminSession {
  id: string;
  subject: string;
  name: string;
  email: string;
  avatar: string;
  permissions: AdminPermissions;
  csrfToken: string;
  expiresAt: number;
}

export class AdminSessionsStore {
  #db: BerryDatabase;

  constructor(database: BerryDatabase) {
    this.#db = database;
  }

  public async create(input: {
    subject: string;
    name: string;
    email: string;
    avatar: string;
    permissions: AdminPermissions;
  }): Promise<AdminSession> {
    const now = Date.now();
    const session: AdminSession = {
      ...input,
      id: randomBytes(32).toString("base64url"),
      csrfToken: randomBytes(24).toString("base64url"),
      expiresAt: now + 86_400_000,
    };

    this.#db.run(
      "INSERT INTO admin_sessions (id, subject, name, email, avatar, permissions_json, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      session.id,
      session.subject,
      session.name,
      session.email,
      session.avatar,
      JSON.stringify(session.permissions),
      session.csrfToken,
      session.expiresAt,
      now,
    );

    return session;
  }

  public async get(id: string): Promise<AdminSession | null> {
    if (!id) {
      return null;
    }

    const row = this.#db.get("SELECT * FROM admin_sessions WHERE id = ?", id);

    if (!row) {
      return null;
    }

    if (Number(row.expires_at) <= Date.now()) {
      await this.delete(id);

      return null;
    }

    return mapRow<AdminSession>(row, {
      json: { permissions_json: "permissions" },
      omit: ["created_at"],
    });
  }

  public async delete(id: string): Promise<void> {
    this.#db.run("DELETE FROM admin_sessions WHERE id = ?", id);
  }
}
